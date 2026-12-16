//! Application identity, icon style/seasonal resolution, Windows taskbar details, and Linux AppImage desktop integration.
use chrono::{Datelike, Local, NaiveDate};
use gsm_settings::preferences::Preferences;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};

const AVAILABLE_ICON_STYLES: [&str; 4] = ["gsm", "gsm_cute", "gsm_jacked", "gsm_cursed"];
const RARE_ICON_STYLE: &str = "gsm_rare_metal_slime";

pub fn is_dev_only_icon_style(style: &str) -> bool {
    matches!(
        strip_style_bracket_suffix(style),
        "gsm_rare" | "gsm_rare_metal_slime"
    )
}

pub fn sanitize_configured_icon_style(style: &str, allow_dev_icons: bool) -> &str {
    let trimmed = style.trim();
    if trimmed.is_empty() || (!allow_dev_icons && is_dev_only_icon_style(trimmed)) {
        "gsm"
    } else {
        trimmed
    }
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct AppliedWindowIcons {
    icon_path: PathBuf,
    dpi: u32,
    big: isize,
    small: isize,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum SeasonalEvent {
    Halloween,
    Christmas,
}

#[derive(Default)]
pub struct IconPresentation {
    use_rare_icon: AtomicBool,
    random_style: Mutex<String>,
    icon_downloads: Mutex<HashMap<String, Option<Instant>>>,
    titlebar_icon_cache: Mutex<Option<(PathBuf, String)>>,
    #[cfg(windows)]
    window_icons: Mutex<HashMap<isize, AppliedWindowIcons>>,
}

#[cfg(windows)]
impl Drop for IconPresentation {
    fn drop(&mut self) {
        let icons = std::mem::take(self.window_icons.get_mut().unwrap());
        for entry in icons.into_values() {
            destroy_windows_icon_pair(entry.big, entry.small);
        }
    }
}

impl IconPresentation {
    pub fn new() -> Self {
        let roll = uuid::Uuid::new_v4().as_bytes()[0];
        // ~1% chance matching Electron's `Math.random() < 0.01` rare startup icon.
        let use_rare_icon = roll < 3;
        Self {
            use_rare_icon: AtomicBool::new(use_rare_icon),
            random_style: Mutex::new(String::new()),
            icon_downloads: Mutex::new(HashMap::new()),
            titlebar_icon_cache: Mutex::new(None),
            #[cfg(windows)]
            window_icons: Mutex::new(HashMap::new()),
        }
    }

    pub fn clear_rare_override(&self) {
        self.use_rare_icon.store(false, Ordering::Relaxed);
    }

    pub fn use_rare_icon(&self) -> bool {
        self.use_rare_icon.load(Ordering::Relaxed)
    }

    pub fn refresh_random_style(&self, configured_style: &str) {
        let mut guard = self.random_style.lock().unwrap();
        if configured_style.contains("random") {
            let idx = (uuid::Uuid::new_v4().as_bytes()[1] as usize) % AVAILABLE_ICON_STYLES.len();
            *guard = AVAILABLE_ICON_STYLES[idx].to_owned();
        } else {
            guard.clear();
        }
    }

    pub fn resolved_random_style(&self, configured_style: &str) -> String {
        if !configured_style.contains("random") {
            return configured_style.to_owned();
        }
        let mut guard = self.random_style.lock().unwrap();
        if guard.is_empty() {
            let idx = (uuid::Uuid::new_v4().as_bytes()[1] as usize) % AVAILABLE_ICON_STYLES.len();
            *guard = AVAILABLE_ICON_STYLES[idx].to_owned();
        }
        guard.clone()
    }
}

pub fn get_seasonal_event(disabled: bool, date: NaiveDate) -> Option<SeasonalEvent> {
    if disabled {
        return None;
    }
    let month = date.month();
    if month == 12 {
        return Some(SeasonalEvent::Christmas);
    }
    let launch_year = date.year() == 2026;
    let day = date.day();
    let in_halloween = (month == 10 && day >= if launch_year { 24 } else { 15 })
        || (month == 11 && day <= if launch_year { 7 } else { 1 });
    in_halloween.then_some(SeasonalEvent::Halloween)
}

pub fn active_seasonal_event(disabled: bool) -> Option<SeasonalEvent> {
    get_seasonal_event(disabled, Local::now().date_naive())
}

pub fn resolve_seasonal_icon_style(style: &str, event: Option<SeasonalEvent>) -> String {
    if style != "gsm" {
        return style.to_owned();
    }
    match event {
        Some(SeasonalEvent::Halloween) => "gsm-halloween".into(),
        Some(SeasonalEvent::Christmas) => "gsm-christmas".into(),
        None => style.to_owned(),
    }
}

pub fn strip_style_bracket_suffix(style: &str) -> &str {
    match style.find('[') {
        Some(idx) if style[idx..].contains(']') => &style[..idx],
        _ => style,
    }
}

pub fn icon_extension() -> &'static str {
    if cfg!(windows) {
        "ico"
    } else {
        "png"
    }
}

pub fn resolve_tray_style_name(configured_icon_style: &str, resolved_random_style: &str) -> String {
    let effective = if configured_icon_style.contains("random") {
        resolved_random_style
    } else {
        configured_icon_style
    };
    if configured_icon_style.contains("[tray]") {
        effective.replace("[tray]", "")
    } else {
        "gsm".into()
    }
}

pub fn get_window_icon_path(
    assets_dir: &Path,
    configured_icon_style: &str,
    resolved_random_style: &str,
    seasonal_event: Option<SeasonalEvent>,
    use_rare_icon: bool,
) -> PathBuf {
    let effective = if configured_icon_style.contains("random") {
        resolved_random_style
    } else {
        configured_icon_style
    };
    let clean_style = strip_style_bracket_suffix(effective);
    let seasonal_style = resolve_seasonal_icon_style(clean_style, seasonal_event);
    let ext = icon_extension();
    if use_rare_icon && seasonal_style == clean_style {
        return assets_dir.join(format!("{RARE_ICON_STYLE}.{ext}"));
    }
    assets_dir.join(format!("{seasonal_style}.{ext}"))
}

pub fn get_tray_base_icon_path(
    assets_dir: &Path,
    configured_icon_style: &str,
    resolved_random_style: &str,
    seasonal_event: Option<SeasonalEvent>,
) -> PathBuf {
    let tray_style = resolve_tray_style_name(configured_icon_style, resolved_random_style);
    let style = resolve_seasonal_icon_style(&tray_style, seasonal_event);
    assets_dir.join(format!("{style}.{}", icon_extension()))
}

pub fn get_status_tray_icon_path(
    assets_dir: &Path,
    state_suffix: &str,
    seasonal_event: Option<SeasonalEvent>,
) -> PathBuf {
    let style = resolve_seasonal_icon_style("gsm", seasonal_event);
    assets_dir.join(format!("{style}-{state_suffix}.{}", icon_extension()))
}

fn read_icon_prefs(app: &tauri::AppHandle) -> (String, bool) {
    let paths = &app.state::<crate::settings::Settings>().paths;
    let prefs = Preferences::new(&paths.active);
    let raw_style = prefs
        .get("iconStyle")
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();
    let style = sanitize_configured_icon_style(&raw_style, crate::LOCAL_BUILD).to_owned();
    let disabled = prefs
        .get("seasonalEffectsDisabled")
        .ok()
        .flatten()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    (style, disabled)
}

pub fn current_window_icon_path(app: &tauri::AppHandle) -> PathBuf {
    let (configured, disabled) = read_icon_prefs(app);
    let presentation = app.state::<IconPresentation>();
    let resolved = presentation.resolved_random_style(&configured);
    let assets_dir = app.state::<crate::desktop_state::DesktopState>().assets_dir();
    let desired = get_window_icon_path(
        &assets_dir,
        &configured,
        &resolved,
        active_seasonal_event(disabled),
        presentation.use_rare_icon(),
    );
    available_icon(app, &desired).unwrap_or_else(|| assets_dir.join(format!("gsm.{}", icon_extension())))
}

fn available_icon(app: &tauri::AppHandle, desired: &Path) -> Option<PathBuf> {
    if desired.is_file() {
        return Some(desired.to_owned());
    }
    let id = format!("icons/{}", desired.file_name()?.to_str()?);
    if !gsm_packages::downloads::contains(&id) {
        return None;
    }
    let cache = gsm_packages::download_cache().ok()?;
    if let Some(path) = gsm_packages::downloads::cached_asset(&cache, &id, None) {
        return Some(path);
    }
    let style = app.state::<IconPresentation>();
    let mut downloads = style.icon_downloads.lock().unwrap();
    if downloads.get(&id).is_some_and(|state| {
        state.is_none_or(|retry| Instant::now() < retry)
    }) {
        return None;
    }
    downloads.insert(id.clone(), None);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = gsm_packages::downloads::ensure_asset(&cache, &id, None);
        let style = app.state::<IconPresentation>();
        let mut downloads = style.icon_downloads.lock().unwrap();
        if let Err(error) = result {
            downloads.insert(id.clone(), Some(Instant::now() + Duration::from_secs(60)));
            crate::desktop_log::stderr_only(
                "identity",
                "WARNING",
                format!("Could not load {id}: {error}"),
            );
            return;
        }
        downloads.remove(&id);
        drop(downloads);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || refresh_icon_presentation(&handle));
    });
    None
}

pub fn current_tray_icon_path(app: &tauri::AppHandle, state_suffix: Option<&str>) -> PathBuf {
    let (configured, disabled) = read_icon_prefs(app);
    let assets_dir = app.state::<crate::desktop_state::DesktopState>().assets_dir();
    let event = active_seasonal_event(disabled);
    if let Some(suffix) = state_suffix {
        let candidate = get_status_tray_icon_path(&assets_dir, suffix, event);
        if let Some(path) = available_icon(app, &candidate) {
            return path;
        }
        let fallback = get_status_tray_icon_path(&assets_dir, suffix, None);
        if fallback.is_file() {
            return fallback;
        }
    }
    let resolved = app
        .state::<IconPresentation>()
        .resolved_random_style(&configured);
    let desired = get_tray_base_icon_path(&assets_dir, &configured, &resolved, event);
    available_icon(app, &desired).unwrap_or_else(|| assets_dir.join(format!("gsm.{}", icon_extension())))
}

pub fn apply_icon_style(app: &tauri::AppHandle, next_icon_style: Option<&str>) -> Result<(), String> {
    if let Some(style) = next_icon_style {
        let trimmed = sanitize_configured_icon_style(style, crate::LOCAL_BUILD);
        let paths = &app.state::<crate::settings::Settings>().paths;
        Preferences::new(&paths.active)
            .patch(&serde_json::json!({ "iconStyle": trimmed }))?;
        let presentation = app.state::<IconPresentation>();
        presentation.clear_rare_override();
        presentation.refresh_random_style(trimmed);
    } else {
        let (configured, _) = read_icon_prefs(app);
        app.state::<IconPresentation>().refresh_random_style(&configured);
    }

    refresh_icon_presentation(app);
    Ok(())
}

pub fn apply_current_window_icon(app: &tauri::AppHandle, window: &WebviewWindow) {
    let icon_path = current_window_icon_path(app);
    if icon_path.is_file() {
        apply_window_icon(app, window, &icon_path, true);
    }
}

fn resolve_titlebar_icon_file(app: &tauri::AppHandle, window_icon_path: &Path) -> Option<PathBuf> {
    let png_sibling = window_icon_path.with_extension("png");
    if png_sibling.is_file() {
        return Some(png_sibling);
    }
    if window_icon_path.is_file() {
        return Some(window_icon_path.to_path_buf());
    }
    let fallback = app
        .state::<crate::desktop_state::DesktopState>()
        .assets_dir()
        .join("gsm.png");
    fallback.is_file().then_some(fallback)
}

pub fn encode_titlebar_icon_data_url(path: &Path) -> Option<String> {
    use base64::Engine;
    let img = image::open(path).ok()?;
    let resized = img.resize_exact(32, 32, image::imageops::FilterType::Triangle);
    let mut buffer = std::io::Cursor::new(Vec::new());
    resized.write_to(&mut buffer, image::ImageFormat::Png).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(buffer.into_inner())
    ))
}

fn cached_titlebar_icon_for_path(
    app: &tauri::AppHandle,
    window_icon_path: &Path,
) -> (Option<String>, bool) {
    let Some(file) = resolve_titlebar_icon_file(app, window_icon_path) else {
        return (None, false);
    };
    let presentation = app.state::<IconPresentation>();
    {
        let cache = presentation.titlebar_icon_cache.lock().unwrap();
        if let Some((cached_path, cached_url)) = cache.as_ref() {
            if cached_path == &file {
                return (Some(cached_url.clone()), false);
            }
        }
    }
    let encoded = encode_titlebar_icon_data_url(&file);
    if let Some(ref url) = encoded {
        *presentation.titlebar_icon_cache.lock().unwrap() = Some((file, url.clone()));
        return (encoded, true);
    }
    (None, false)
}

pub fn titlebar_icon_data_url(app: &tauri::AppHandle) -> Option<String> {
    let icon_path = current_window_icon_path(app);
    cached_titlebar_icon_for_path(app, &icon_path).0
}

pub fn refresh_icon_presentation(app: &tauri::AppHandle) {
    let icon_path = current_window_icon_path(app);
    if icon_path.is_file() {
        let hub = crate::desktop_state::find_hub_window(app);
        let hub_label = hub.as_ref().map(|w| w.label().to_owned());
        if let Some(ref hub_window) = hub {
            apply_window_icon(app, hub_window, &icon_path, true);
            let (icon_url, changed) = cached_titlebar_icon_for_path(app, &icon_path);
            if changed {
                if let Some(url) = icon_url {
                    crate::desktop_state::emit_to_window(
                        app,
                        hub_window.label(),
                        "window.titlebarIconChanged",
                        &[serde_json::json!(url)],
                    );
                }
            }
        }
        for label in crate::desktop_state::desktop_window_labels(app) {
            if hub_label.as_deref() == Some(label.as_str()) {
                continue;
            }
            if let Some(window) = app.get_webview_window(&label) {
                apply_window_icon(app, &window, &icon_path, true);
            }
        }
        for (label, window) in app.webview_windows() {
            if hub_label.as_deref() == Some(label.as_str()) {
                continue;
            }
            if app
                .state::<crate::desktop_state::DesktopState>()
                .window_scope(&label)
                .as_deref()
                == Some("card-dialog")
            {
                apply_window_icon(app, &window, &icon_path, true);
            }
        }
    }
    crate::tray::refresh_presentation(app);
}

pub fn get_windows_app_id(is_packaged: bool) -> &'static str {
    if crate::PORTABLE_PREVIEW {
        "com.beangate.gamesentenceminer.preview"
    } else if is_packaged {
        "com.beangate.gamesentenceminer"
    } else {
        // The old Electron development shortcut may still claim the `.dev` ID.
        "com.beangate.gamesentenceminer.desktop.dev"
    }
}

/// Gives non-default icons a style-scoped Windows AppUserModelID so Windows 11's
/// taskbar does not override the window icon with a cached Start Menu or
/// ImplicitAppShortcuts `.lnk` icon bound to the base default ID.
pub fn get_windows_window_app_id(is_packaged: bool, icon_path: &Path) -> String {
    let base = get_windows_app_id(is_packaged);
    let stem = icon_path
        .to_str()
        .and_then(|raw| raw.rsplit(['/', '\\']).find(|part| !part.is_empty()))
        .and_then(|name| Path::new(name).file_stem().and_then(|s| s.to_str()))
        .or_else(|| icon_path.file_stem().and_then(|s| s.to_str()))
        .unwrap_or("gsm");
    let sanitized: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .collect();
    if sanitized.is_empty() || sanitized.eq_ignore_ascii_case("gsm") {
        base.to_owned()
    } else {
        format!("{base}.{sanitized}")
    }
}

pub fn quote_windows_argument(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"')) {
        return arg.to_owned();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
        } else {
            out.extend(std::iter::repeat_n('\\', backslashes));
            out.push(ch);
            backslashes = 0;
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    out
}

pub fn init_process_identity(app: &tauri::AppHandle) {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
        let icon_path = current_window_icon_path(app);
        let app_id = get_windows_window_app_id(!crate::LOCAL_BUILD, &icon_path);
        let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(app_id)) };
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
    #[cfg(all(target_os = "linux", not(feature = "portable-preview")))]
    {
        ensure_linux_portal_desktop_entry();
    }
}

pub fn normalize_windows_shell_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.into_owned()
    }
}

#[cfg(windows)]
fn destroy_windows_icon_pair(big: isize, small: isize) {
    use std::ffi::c_void;
    use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, HICON};

    unsafe {
        if big != 0 {
            let _ = DestroyIcon(HICON(big as *mut c_void));
        }
        if small != 0 && small != big {
            let _ = DestroyIcon(HICON(small as *mut c_void));
        }
    }
}

#[cfg(windows)]
fn load_windows_hicon(
    icon_path: &Path,
    cx: i32,
    cy: i32,
) -> Option<windows::Win32::UI::WindowsAndMessaging::HICON> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::WindowsAndMessaging::{
        LoadImageW, HICON, IMAGE_ICON, LR_DEFAULTSIZE, LR_LOADFROMFILE,
    };

    let wide: Vec<u16> = icon_path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let (req_cx, req_cy, flags) = if cx > 0 && cy > 0 {
        (cx, cy, LR_LOADFROMFILE)
    } else {
        (0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE)
    };
    let handle = unsafe {
        LoadImageW(
            None,
            PCWSTR(wide.as_ptr()),
            IMAGE_ICON,
            req_cx,
            req_cy,
            flags,
        )
        .or_else(|_| {
            if req_cx > 0 && req_cy > 0 {
                LoadImageW(
                    None,
                    PCWSTR(wide.as_ptr()),
                    IMAGE_ICON,
                    0,
                    0,
                    LR_LOADFROMFILE | LR_DEFAULTSIZE,
                )
            } else {
                Err(windows::core::Error::empty())
            }
        })
    }
    .ok()?;
    if handle.is_invalid() {
        return None;
    }
    Some(HICON(handle.0))
}

#[cfg(windows)]
unsafe fn set_windows_app_details_on_hwnd(
    hwnd: windows::Win32::Foundation::HWND,
    relaunch_cmd: &str,
    icon_resource: &str,
    app_id: &str,
) -> windows::core::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{GUID, PWSTR};
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::System::Com::CoTaskMemAlloc;
    use windows::Win32::System::Com::StructuredStorage::{
        PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
    };
    use windows::Win32::System::Variant::VT_LPWSTR;
    use windows::Win32::UI::Shell::PropertiesSystem::{
        IPropertyStore, SHGetPropertyStoreForWindow,
    };

    let store = SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd)?;

    const PKEY_AUMID_FMTID: GUID = GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3);
    let set_str = |pid: u32, val: &str| -> windows::core::Result<()> {
        let wide: Vec<u16> = std::ffi::OsStr::new(val)
            .encode_wide()
            .chain(Some(0))
            .collect();
        let byte_len = wide.len() * 2;
        let ptr = CoTaskMemAlloc(byte_len) as *mut u16;
        if ptr.is_null() {
            return Err(windows::core::Error::from_hresult(
                windows::Win32::Foundation::E_OUTOFMEMORY,
            ));
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        let pv = PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_LPWSTR,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 {
                        pwszVal: PWSTR(ptr),
                    },
                }),
            },
        };
        let key = PROPERTYKEY {
            fmtid: PKEY_AUMID_FMTID,
            pid,
        };
        let res = store.SetValue(&key, &pv);
        let mut pv_mut = pv;
        let _ = windows::Win32::System::Com::StructuredStorage::PropVariantClear(&mut pv_mut);
        res
    };

    set_str(2, relaunch_cmd)?;
    set_str(4, "GameSentenceMiner")?;
    set_str(3, icon_resource)?;
    // Setting the ID last tells Explorer to rebind the taskbar button.
    set_str(5, app_id)?;
    store.Commit()?;
    Ok(())
}

#[cfg(windows)]
unsafe fn refresh_windows_taskbar_tab(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{ITaskbarList, TaskbarList};
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindowVisible};

    if !IsWindowVisible(hwnd).as_bool() {
        return;
    }
    let was_foreground = GetForegroundWindow() == hwnd;
    let Ok(taskbar): windows::core::Result<ITaskbarList> =
        CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)
    else {
        return;
    };
    if taskbar.HrInit().is_ok() {
        let _ = taskbar.DeleteTab(hwnd);
        let _ = taskbar.AddTab(hwnd);
        if was_foreground {
            let _ = taskbar.ActivateTab(hwnd);
        }
    }
}

pub fn window_hwnd_key(window: &WebviewWindow) -> isize {
    #[cfg(windows)]
    {
        window.hwnd().map_or(0, |h| h.0 as isize)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        0
    }
}

pub fn clear_window_icons(app: &tauri::AppHandle, hwnd_key: isize) {
    #[cfg(windows)]
    {
        if hwnd_key == 0 {
            return;
        }
        if let Some(presentation) = app.try_state::<IconPresentation>() {
            if let Some(prev) = presentation.window_icons.lock().unwrap().remove(&hwnd_key) {
                destroy_windows_icon_pair(prev.big, prev.small);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, hwnd_key);
    }
}

pub fn apply_window_icon(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    icon_path: &Path,
    update_app_details: bool,
) {
    #[cfg(windows)]
    {
        let app_handle = app.clone();
        let target = window.clone();
        let icon_path = icon_path.to_path_buf();
        let app_details = update_app_details.then(|| {
            let profile_dir = app
                .state::<crate::desktop_state::DesktopState>()
                .profile_dir
                .clone();
            let executable = std::env::current_exe().unwrap_or_default();
            let mut command_parts = vec![normalize_windows_shell_path(&executable)];
            if let Some(profile) = profile_dir.as_deref() {
                command_parts.push("-profile".into());
                command_parts.push(normalize_windows_shell_path(profile));
            }
            let relaunch_cmd = command_parts
                .iter()
                .map(|p| quote_windows_argument(p))
                .collect::<Vec<_>>()
                .join(" ");
            let app_id = get_windows_window_app_id(!crate::LOCAL_BUILD, &icon_path);
            let icon_resource = format!("{},0", normalize_windows_shell_path(&icon_path));
            (relaunch_cmd, icon_resource, app_id)
        });
        let _ = window.run_on_main_thread(move || {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::HiDpi::{
                GetDpiForSystem, GetDpiForWindow, GetSystemMetricsForDpi,
            };
            use windows::Win32::UI::WindowsAndMessaging::{
                SendMessageW, SetWindowPos, ICON_BIG, ICON_SMALL, SM_CXICON, SM_CXSMICON,
                SM_CYICON, SM_CYSMICON, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
                SWP_NOZORDER, WM_SETICON,
            };

            let Ok(hwnd) = target.hwnd() else {
                return;
            };
            let hwnd_key = hwnd.0 as isize;
            let dpi = unsafe {
                let win_dpi = GetDpiForWindow(hwnd);
                if win_dpi != 0 {
                    win_dpi
                } else {
                    let sys_dpi = GetDpiForSystem();
                    if sys_dpi != 0 { sys_dpi } else { 96 }
                }
            };

            if let Some(presentation) = app_handle.try_state::<IconPresentation>() {
                let guard = presentation.window_icons.lock().unwrap();
                if guard
                    .get(&hwnd_key)
                    .is_some_and(|applied| applied.icon_path == icon_path && applied.dpi == dpi)
                {
                    return;
                }
            }

            // Tauri's `set_icon` only calls tao's `set_window_icon` (`ICON_SMALL` / titlebar)
            // and never updates `ICON_BIG`, leaving the Windows taskbar stuck on the exe default.
            // Load DPI-native big and small HICONs directly from the `.ico` and set both.
            let (big_cx, big_cy, small_cx, small_cy) = unsafe {
                (
                    GetSystemMetricsForDpi(SM_CXICON, dpi),
                    GetSystemMetricsForDpi(SM_CYICON, dpi),
                    GetSystemMetricsForDpi(SM_CXSMICON, dpi),
                    GetSystemMetricsForDpi(SM_CYSMICON, dpi),
                )
            };
            let big = load_windows_hicon(&icon_path, big_cx, big_cy);
            let small = load_windows_hicon(&icon_path, small_cx, small_cy);

            let mut icon_path_changed = false;
            if let (Some(big_icon), Some(small_icon)) = (big, small) {
                unsafe {
                    SendMessageW(
                        hwnd,
                        WM_SETICON,
                        Some(WPARAM(ICON_BIG as usize)),
                        Some(LPARAM(big_icon.0 as isize)),
                    );
                    SendMessageW(
                        hwnd,
                        WM_SETICON,
                        Some(WPARAM(ICON_SMALL as usize)),
                        Some(LPARAM(small_icon.0 as isize)),
                    );
                }
                let prev = app_handle.try_state::<IconPresentation>().and_then(|p| {
                    p.window_icons.lock().unwrap().insert(
                        hwnd_key,
                        AppliedWindowIcons {
                            icon_path: icon_path.clone(),
                            dpi,
                            big: big_icon.0 as isize,
                            small: small_icon.0 as isize,
                        },
                    )
                });
                if let Some(old) = prev {
                    icon_path_changed = old.icon_path != icon_path;
                    destroy_windows_icon_pair(old.big, old.small);
                }
            } else {
                destroy_windows_icon_pair(
                    big.map_or(0, |h| h.0 as isize),
                    small.map_or(0, |h| h.0 as isize),
                );
                if let Ok(image) = crate::native::icon_from_path(&icon_path) {
                    let _ = target.set_icon(image);
                }
            }

            if let Some((relaunch_cmd, icon_resource, app_id)) = app_details {
                unsafe {
                    if let Err(err) = set_windows_app_details_on_hwnd(
                        hwnd,
                        &relaunch_cmd,
                        &icon_resource,
                        &app_id,
                    ) {
                        crate::desktop_log::stderr_only(
                            "identity",
                            "WARNING",
                            format!("Failed to update Windows taskbar app details: {err}"),
                        );
                    }
                }
            }

            unsafe {
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
                if icon_path_changed {
                    refresh_windows_taskbar_tab(hwnd);
                }
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (app, update_app_details);
        if let Ok(image) = crate::native::icon_from_path(icon_path) {
            let _ = window.set_icon(image);
        }
    }
}

pub fn write_data_dir_registry(data_dir: &Path, has_profile: bool) {
    if has_profile {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::w;
        use windows::Win32::System::Registry::{
            RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
        };
        unsafe {
            let mut key = HKEY::default();
            if RegCreateKeyW(HKEY_CURRENT_USER, w!("Software\\GameSentenceMiner"), &mut key).is_ok()
            {
                let text: Vec<u16> = data_dir
                    .as_os_str()
                    .encode_wide()
                    .chain(Some(0))
                    .collect();
                let bytes = std::slice::from_raw_parts(text.as_ptr() as *const u8, text.len() * 2);
                let _ = RegSetValueExW(key, w!("DataDir"), None, REG_SZ, Some(bytes));
                let _ = RegCloseKey(key);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
    }
}

#[cfg(any(test, all(target_os = "linux", not(feature = "portable-preview"))))]
fn linux_portal_desktop_entry_contents(executable: &str, development: bool) -> String {
    let escaped_exec = format!(
        "\"{}\"",
        executable
            .replace('\\', "\\\\")
            .replace('`', "\\`")
            .replace('"', "\\\"")
            .replace('$', "\\$")
    );
    let no_display = if development { "true" } else { "false" };
    format!(
        "[Desktop Entry]\nType=Application\nName=GameSentenceMiner\nExec={escaped_exec} --no-sandbox %U\nIcon=com.beangate.gamesentenceminer\nStartupWMClass=GameSentenceMiner\nNoDisplay={no_display}\nX-GSM-Portal-Identity=true\n"
    )
}

#[cfg(any(test, all(target_os = "linux", not(feature = "portable-preview"))))]
fn write_linux_portal_desktop_entry(entry_path: &Path, executable: &str, development: bool) {
    let contents = linux_portal_desktop_entry_contents(executable, development);
    if let Some(parent) = entry_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(existing) = std::fs::read_to_string(entry_path) {
        if development || !existing.contains("X-GSM-Portal-Identity=true") || existing == contents {
            return;
        }
    }
    let _ = std::fs::write(entry_path, contents);
}

#[cfg(all(target_os = "linux", not(feature = "portable-preview")))]
fn ensure_linux_portal_desktop_entry() {
    let appimage = std::env::var_os("APPIMAGE")
        .map(|s| s.to_string_lossy().trim().to_owned())
        .filter(|s| !s.is_empty() && Path::new(s).exists());
    let development = appimage.is_none();
    let executable = appimage.or_else(|| {
        if !crate::window_platform::uses_wayland_shortcut_portal()
            || std::env::var_os("GSM_SMOKE_TEST").is_some()
            || std::env::var_os("GSM_APP_ROOT").is_none()
        {
            return None;
        }
        std::env::current_exe().ok().map(|path| path.to_string_lossy().into_owned())
    });
    let Some(executable) = executable else {
        return;
    };
    let home = std::env::var("HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| dirs::home_dir().map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let data_home = std::env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Path::new(&home).join(".local/share").to_string_lossy().into_owned());
    let entry_path = Path::new(&data_home)
        .join("applications")
        .join("com.beangate.gamesentenceminer.desktop");
    write_linux_portal_desktop_entry(&entry_path, &executable, development);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seasonal_halloween_windows_match_launch_and_standard_years() {
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 10, 23).unwrap()),
            None
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 10, 24).unwrap()),
            Some(SeasonalEvent::Halloween)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 11, 7).unwrap()),
            Some(SeasonalEvent::Halloween)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 11, 8).unwrap()),
            None
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2027, 10, 15).unwrap()),
            Some(SeasonalEvent::Halloween)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2027, 11, 2).unwrap()),
            None
        );
        assert_eq!(
            get_seasonal_event(true, NaiveDate::from_ymd_opt(2026, 10, 31).unwrap()),
            None
        );
    }

    #[test]
    fn seasonal_christmas_covers_entire_december_and_honors_opt_out() {
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 11, 30).unwrap()),
            None
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 12, 1).unwrap()),
            Some(SeasonalEvent::Christmas)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 12, 15).unwrap()),
            Some(SeasonalEvent::Christmas)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 12, 25).unwrap()),
            Some(SeasonalEvent::Christmas)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2026, 12, 31).unwrap()),
            Some(SeasonalEvent::Christmas)
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2027, 1, 1).unwrap()),
            None
        );
        assert_eq!(
            get_seasonal_event(false, NaiveDate::from_ymd_opt(2027, 12, 1).unwrap()),
            Some(SeasonalEvent::Christmas)
        );
        assert_eq!(
            get_seasonal_event(true, NaiveDate::from_ymd_opt(2026, 12, 25).unwrap()),
            None
        );
    }

    #[test]
    fn resolves_tray_and_window_icon_styles() {
        assert_eq!(resolve_tray_style_name("gsm_cute", "gsm_cute"), "gsm");
        assert_eq!(
            resolve_tray_style_name("gsm_cute[tray]", "gsm_cute"),
            "gsm_cute"
        );
        assert_eq!(
            resolve_tray_style_name("random[tray]", "gsm_jacked"),
            "gsm_jacked"
        );
        assert_eq!(
            resolve_seasonal_icon_style("gsm", Some(SeasonalEvent::Halloween)),
            "gsm-halloween"
        );
        assert_eq!(
            resolve_seasonal_icon_style("gsm", Some(SeasonalEvent::Christmas)),
            "gsm-christmas"
        );
        assert_eq!(
            resolve_seasonal_icon_style("gsm_cute", Some(SeasonalEvent::Halloween)),
            "gsm_cute"
        );
        assert_eq!(
            resolve_seasonal_icon_style("gsm_cute", Some(SeasonalEvent::Christmas)),
            "gsm_cute"
        );
        assert_eq!(strip_style_bracket_suffix("gsm_cute[tray]"), "gsm_cute");
        assert_eq!(
            resolve_tray_style_name("gsm_rare_metal_slime", "gsm_cute"),
            "gsm"
        );
        assert_eq!(
            resolve_tray_style_name("gsm_rare_metal_slime[tray]", "gsm_cute"),
            "gsm_rare_metal_slime"
        );
        assert_eq!(
            resolve_seasonal_icon_style("gsm_rare_metal_slime", Some(SeasonalEvent::Halloween)),
            "gsm_rare_metal_slime"
        );
        assert_eq!(
            resolve_seasonal_icon_style("gsm_rare_metal_slime", Some(SeasonalEvent::Christmas)),
            "gsm_rare_metal_slime"
        );
        let assets = Path::new("assets");
        let ext = icon_extension();
        assert_eq!(
            get_window_icon_path(assets, "gsm", "", Some(SeasonalEvent::Christmas), false),
            assets.join(format!("gsm-christmas.{ext}"))
        );
        assert_eq!(
            get_status_tray_icon_path(assets, "ready", Some(SeasonalEvent::Christmas)),
            assets.join(format!("gsm-christmas-ready.{ext}"))
        );
        assert_eq!(
            get_window_icon_path(assets, "gsm", "", None, true),
            assets.join(format!("gsm_rare_metal_slime.{ext}"))
        );
        assert_eq!(
            get_window_icon_path(assets, "gsm_rare_metal_slime", "", None, false),
            assets.join(format!("gsm_rare_metal_slime.{ext}"))
        );
        assert_eq!(
            get_window_icon_path(assets, "gsm_rare_metal_slime[tray]", "", None, false),
            assets.join(format!("gsm_rare_metal_slime.{ext}"))
        );
    }

    #[test]
    fn restricts_manual_metal_slime_selection_to_dev_builds() {
        assert_eq!(
            sanitize_configured_icon_style("gsm_rare_metal_slime", true),
            "gsm_rare_metal_slime"
        );
        assert_eq!(
            sanitize_configured_icon_style("gsm_rare_metal_slime[tray]", true),
            "gsm_rare_metal_slime[tray]"
        );
        assert_eq!(
            sanitize_configured_icon_style("gsm_rare_metal_slime", false),
            "gsm"
        );
        assert_eq!(
            sanitize_configured_icon_style("gsm_rare_metal_slime[tray]", false),
            "gsm"
        );
        assert_eq!(sanitize_configured_icon_style("gsm_rare", false), "gsm");
        assert_eq!(
            sanitize_configured_icon_style("gsm_cute[tray]", false),
            "gsm_cute[tray]"
        );
    }

    #[test]
    fn scopes_windows_app_id_for_non_default_icons() {
        assert_eq!(
            get_windows_window_app_id(true, Path::new(r"C:\app\assets\gsm.ico")),
            get_windows_app_id(true)
        );
        assert_eq!(
            get_windows_window_app_id(false, Path::new(r"G:\GSM\assets\gsm_rare_metal_slime.ico")),
            format!("{}.gsm_rare_metal_slime", get_windows_app_id(false))
        );
        assert_eq!(
            get_windows_window_app_id(true, Path::new(r"C:\app\assets\gsm_rare_metal_slime.ico")),
            format!("{}.gsm_rare_metal_slime", get_windows_app_id(true))
        );
        assert!(
            get_windows_window_app_id(false, Path::new(r"G:\GSM\assets\gsm_rare_metal_slime.ico"))
                .len()
                <= 128
        );
    }

    #[test]
    #[cfg(windows)]
    fn writes_windows_property_store_and_taskbar_hicon_on_hwnd() {
        use windows::core::{w, GUID};
        use windows::Win32::Foundation::{LPARAM, PROPERTYKEY, WPARAM};
        use windows::Win32::System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::System::Variant::VT_LPWSTR;
        use windows::Win32::UI::Shell::PropertiesSystem::{
            IPropertyStore, SHGetPropertyStoreForWindow,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, SendMessageW, ICON_BIG, ICON_SMALL, WINDOW_EX_STYLE,
            WM_GETICON, WM_SETICON, WS_OVERLAPPEDWINDOW,
        };

        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let icon_path = manifest_dir.join("../electron-src/assets/gsm_rare_metal_slime.ico");
        let icon_resource = format!("{},0", normalize_windows_shell_path(&icon_path));
        let app_id = get_windows_window_app_id(false, &icon_path);
        let big = load_windows_hicon(&icon_path, 32, 32).expect("big hicon");
        let small = load_windows_hicon(&icon_path, 16, 16).expect("small hicon");

        unsafe {
            let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("GSM Icon Test"),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                100,
                100,
                None,
                None,
                None,
                None,
            )
            .expect("create test hwnd");

            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(big.0 as isize)),
            );
            SendMessageW(
                hwnd,
                WM_SETICON,
                Some(WPARAM(ICON_SMALL as usize)),
                Some(LPARAM(small.0 as isize)),
            );
            assert_eq!(
                SendMessageW(hwnd, WM_GETICON, Some(WPARAM(ICON_BIG as usize)), Some(LPARAM(0))).0,
                big.0 as isize
            );
            assert_eq!(
                SendMessageW(hwnd, WM_GETICON, Some(WPARAM(ICON_SMALL as usize)), Some(LPARAM(0))).0,
                small.0 as isize
            );

            set_windows_app_details_on_hwnd(hwnd, "gsm-desktop.exe", &icon_resource, &app_id)
                .expect("set_windows_app_details_on_hwnd");

            let store = SHGetPropertyStoreForWindow::<IPropertyStore>(hwnd)
                .expect("read property store");
            const PKEY_AUMID_FMTID: GUID =
                GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3);
            let read_str = |pid: u32| -> String {
                let key = PROPERTYKEY {
                    fmtid: PKEY_AUMID_FMTID,
                    pid,
                };
                let mut pv = store.GetValue(&key).expect("GetValue");
                let text = {
                    let inner = &pv.Anonymous.Anonymous;
                    assert_eq!(inner.vt, VT_LPWSTR);
                    inner.Anonymous.pwszVal.to_string().expect("utf16")
                };
                let _ = windows::Win32::System::Com::StructuredStorage::PropVariantClear(&mut pv);
                text
            };
            assert_eq!(read_str(2), "gsm-desktop.exe");
            assert_eq!(read_str(3), icon_resource);
            assert_eq!(read_str(4), "GameSentenceMiner");
            assert_eq!(read_str(5), app_id);

            let _ = DestroyWindow(hwnd);
            if com.is_ok() {
                CoUninitialize();
            }
        }
        destroy_windows_icon_pair(big.0 as isize, small.0 as isize);
    }

    #[test]
    fn normalizes_windows_verbatim_paths() {
        assert_eq!(
            normalize_windows_shell_path(Path::new(r"\\?\C:\Program Files\GSM\gsm_rare_metal_slime.ico")),
            r"C:\Program Files\GSM\gsm_rare_metal_slime.ico"
        );
        assert_eq!(
            normalize_windows_shell_path(Path::new(r"\\?\UNC\server\share\gsm.ico")),
            r"\\server\share\gsm.ico"
        );
        assert_eq!(
            normalize_windows_shell_path(Path::new(r"G:\GSM\gsm.ico")),
            r"G:\GSM\gsm.ico"
        );
    }

    #[test]
    #[cfg(windows)]
    fn loads_native_windows_hicons_for_metal_slime_taskbar_and_titlebar() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        for rel in [
            "../electron-src/assets/gsm_rare_metal_slime.ico",
            "../electron-src/assets/gsm_rare.ico",
            "../electron-src/assets/gsm.ico",
            "../electron-src/assets/gsm-christmas.ico",
            "../electron-src/assets/gsm-christmas-loading.ico",
            "../electron-src/assets/gsm-christmas-paused.ico",
            "../electron-src/assets/gsm-christmas-ready.ico",
            "../electron-src/assets/gsm-christmas-recording.ico",
        ] {
            let path = manifest_dir.join(rel);
            assert!(path.is_file(), "missing icon fixture: {}", path.display());
            for size in [16, 24, 32, 48] {
                let hicon = load_windows_hicon(&path, size, size)
                    .unwrap_or_else(|| panic!("failed to load {size}px HICON for {rel}"));
                assert_ne!(hicon.0 as isize, 0);
                destroy_windows_icon_pair(hicon.0 as isize, 0);
            }
        }
    }

    #[test]
    fn quotes_windows_command_line_arguments() {
        assert_eq!(quote_windows_argument("simple.exe"), "simple.exe");
        assert_eq!(
            quote_windows_argument(r"C:\Program Files\GSM\gsm.exe"),
            r#""C:\Program Files\GSM\gsm.exe""#
        );
        assert_eq!(quote_windows_argument(r#"C:\dir\"#), r#"C:\dir\"#);
        assert_eq!(
            quote_windows_argument(r#"C:\dir with space\"#),
            r#""C:\dir with space\\""#
        );
    }

    #[test]
    fn linux_portal_desktop_entry_shows_appimage_and_hides_dev_builds() {
        let appimage_entry =
            linux_portal_desktop_entry_contents("/home/user/GameSentenceMiner.AppImage", false);
        assert!(appimage_entry.contains("NoDisplay=false\n"));
        assert!(appimage_entry.contains("X-GSM-Portal-Identity=true\n"));
        assert!(appimage_entry.contains("Exec=\"/home/user/GameSentenceMiner.AppImage\" --no-sandbox %U\n"));

        let dev_entry = linux_portal_desktop_entry_contents("/tmp/gsm-dev", true);
        assert!(dev_entry.contains("NoDisplay=true\n"));
    }

    #[test]
    fn linux_portal_desktop_entry_upgrades_hidden_gsm_entry_without_clobbering_user_entry() {
        let temp = tempfile::tempdir().unwrap();
        let entry_path = temp
            .path()
            .join("applications")
            .join("com.beangate.gamesentenceminer.desktop");

        // Legacy GSM portal entry had NoDisplay=true; AppImage launch upgrades it.
        std::fs::create_dir_all(entry_path.parent().unwrap()).unwrap();
        std::fs::write(
            &entry_path,
            "[Desktop Entry]\nName=GameSentenceMiner\nNoDisplay=true\nX-GSM-Portal-Identity=true\n",
        )
        .unwrap();
        write_linux_portal_desktop_entry(&entry_path, "/opt/GameSentenceMiner.AppImage", false);
        let upgraded = std::fs::read_to_string(&entry_path).unwrap();
        assert!(upgraded.contains("NoDisplay=false\n"));

        // Development launch does not overwrite an existing entry.
        write_linux_portal_desktop_entry(&entry_path, "/tmp/dev-bin", true);
        assert_eq!(std::fs::read_to_string(&entry_path).unwrap(), upgraded);

        // User-managed entry without X-GSM-Portal-Identity=true is never overwritten.
        let custom = "[Desktop Entry]\nName=Custom GSM\nExec=/usr/bin/gsm\n";
        std::fs::write(&entry_path, custom).unwrap();
        write_linux_portal_desktop_entry(&entry_path, "/opt/GameSentenceMiner.AppImage", false);
        assert_eq!(std::fs::read_to_string(&entry_path).unwrap(), custom);
    }
}
