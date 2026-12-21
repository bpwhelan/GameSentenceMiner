use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;

/// A catalog entry is metadata only. OBS selectors belong to the consumer.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureWindow {
    pub id: String,
    pub pid: u32,
    pub title: String,
    pub process_path: Option<String>,
    pub window_class: String,
    pub minimized: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_focused_at: Option<u64>,
}

#[derive(Default)]
struct FocusHistory {
    // Oldest to newest, keyed by both the handle and its owning process.
    windows: Vec<((u32, u32), u64)>,
}

impl FocusHistory {
    fn last_focused_at(&self, window: (u32, u32)) -> Option<u64> {
        self.windows
            .iter()
            .find(|(key, _)| *key == window)
            .map(|(_, at)| *at)
    }

    #[cfg(any(windows, test))]
    fn record(&mut self, window: (u32, u32), now: u64) {
        let mut at = now;
        if let Some(&(last, time)) = self.windows.last() {
            if last == window {
                return;
            }
            // Even events delivered in the same millisecond have a definite order.
            at = now.max(time + 1);
        }
        self.windows.retain(|(key, _)| *key != window);
        self.windows.push((window, at));
        if self.windows.len() > 256 {
            self.windows.remove(0);
        }
    }
}

static HISTORY: Mutex<FocusHistory> = Mutex::new(FocusHistory {
    windows: Vec::new(),
});
static PREVIEWS: Mutex<()> = Mutex::new(());

#[cfg(windows)]
pub fn record_focus(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid != 0 && pid != std::process::id() {
        HISTORY.lock().unwrap().record(
            (hwnd.0 as u32, pid),
            chrono::Utc::now().timestamp_millis() as u64,
        );
    }
}

fn metadata(window: &xcap::Window) -> Option<CaptureWindow> {
    let id = window.id().ok()?;
    let pid = window.pid().ok()?;
    let title = window.title().ok()?;
    if pid == std::process::id() || pid == 0 {
        return None;
    }
    #[cfg(windows)]
    let window_class = window_class(id)?;
    #[cfg(not(windows))]
    let window_class = window.app_name().unwrap_or_default();
    let last_focused_at = HISTORY.lock().unwrap().last_focused_at((id, pid));
    Some(CaptureWindow {
        id: format!("window:{id}:{pid}"),
        pid,
        title,
        process_path: process_path(pid),
        window_class,
        minimized: window.is_minimized().unwrap_or(true),
        last_focused_at,
    })
}

#[cfg(windows)]
fn window_class(id: u32) -> Option<String> {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            GetClassNameW, GetWindowLongW, GWL_EXSTYLE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
        },
    };
    let hwnd = HWND(id as usize as *mut _);
    unsafe {
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if style & WS_EX_APPWINDOW.0 == 0
            && (style & WS_EX_TOOLWINDOW.0 != 0 || gsm_capture::has_visible_owner(hwnd))
        {
            return None;
        }
        let mut class = [0u16; 256];
        let length = GetClassNameW(hwnd, &mut class);
        if length <= 0 {
            return None;
        }
        let class = String::from_utf16_lossy(&class[..length as usize]);
        if matches!(
            class.as_str(),
            "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
        ) {
            return None;
        }
        Some(class)
    }
}

pub fn list() -> Result<Vec<CaptureWindow>, String> {
    Ok(target_windows()?
        .into_iter()
        .filter(|window| {
            !window.title.trim().is_empty()
                && !crate::overlay_magpie::is_scaling_window_class(&window.window_class)
        })
        .collect())
}

#[cfg(target_os = "macos")]
pub(crate) fn target_windows() -> Result<Vec<CaptureWindow>, String> {
    use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFNumberType, CFString};
    use objc2_core_graphics::{CGWindowListCopyWindowInfo, CGWindowListOption};
    use std::ffi::c_void;

    let Some(windows) = CGWindowListCopyWindowInfo(
        CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements,
        0,
    ) else {
        return Ok(Vec::new());
    };
    let id_key = CFString::from_str("kCGWindowNumber");
    let pid_key = CFString::from_str("kCGWindowOwnerPID");
    let owner_key = CFString::from_str("kCGWindowOwnerName");
    let name_key = CFString::from_str("kCGWindowName");
    let sharing_key = CFString::from_str("kCGWindowSharingState");
    let onscreen_key = CFString::from_str("kCGWindowIsOnscreen");
    let self_pid = std::process::id();
    let mut results = Vec::new();
    let count = windows.count();
    for index in 0..count {
        let dict_ptr = unsafe { windows.value_at_index(index) } as *const CFDictionary;
        if dict_ptr.is_null() {
            continue;
        }
        let dict = unsafe { &*dict_ptr };
        let read_i32 = |key: &CFString| -> Option<i32> {
            let value_ptr = unsafe { dict.value((key as *const CFString).cast()) } as *const CFNumber;
            if value_ptr.is_null() {
                return None;
            }
            let mut value = 0i32;
            let ok = unsafe {
                (*value_ptr).value(CFNumberType::IntType, (&mut value as *mut i32).cast::<c_void>())
            };
            ok.then_some(value)
        };
        let read_string = |key: &CFString| -> Option<String> {
            let value_ptr = unsafe { dict.value((key as *const CFString).cast()) } as *const CFString;
            if value_ptr.is_null() {
                return None;
            }
            Some(unsafe { &*value_ptr }.to_string())
        };
        let read_bool = |key: &CFString| -> Option<bool> {
            let value_ptr = unsafe { dict.value((key as *const CFString).cast()) } as *const CFBoolean;
            if value_ptr.is_null() {
                return None;
            }
            Some(unsafe { &*value_ptr }.value())
        };
        if read_i32(sharing_key.as_ref()) == Some(0) {
            continue;
        }
        let Some(id) = read_i32(id_key.as_ref()).and_then(|v| u32::try_from(v).ok()) else {
            continue;
        };
        let Some(pid) = read_i32(pid_key.as_ref()).and_then(|v| u32::try_from(v).ok()) else {
            continue;
        };
        if pid == 0 || pid == self_pid {
            continue;
        }
        let owner = read_string(owner_key.as_ref()).unwrap_or_default();
        let title = read_string(name_key.as_ref()).unwrap_or_default();
        if title == "StatusIndicator" && owner == "Window Server" {
            continue;
        }
        let minimized = !read_bool(onscreen_key.as_ref()).unwrap_or(true);
        let last_focused_at = HISTORY.lock().unwrap().last_focused_at((id, pid));
        results.push(CaptureWindow {
            id: format!("window:{id}:{pid}"),
            pid,
            title,
            process_path: process_path(pid),
            window_class: owner,
            minimized,
            last_focused_at,
        });
    }
    Ok(results)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn target_windows() -> Result<Vec<CaptureWindow>, String> {
    // No capture/portal is started just to populate a picker.
    #[cfg(target_os = "linux")]
    if std::env::var_os("DISPLAY").is_none() {
        return Ok(Vec::new());
    }
    Ok(xcap::Window::all()
        .map_err(|e| e.to_string())?
        .iter()
        .filter_map(metadata)
        .collect())
}

#[derive(Deserialize)]
pub struct PreviewRequest {
    value: String,
    source: CaptureWindow,
}

fn same_window(requested: &CaptureWindow, current: &CaptureWindow) -> bool {
    requested.id == current.id
        && requested.pid == current.pid
        && requested.title == current.title
        && requested.process_path.is_some()
        && requested.process_path == current.process_path
        && requested.window_class == current.window_class
        && !current.minimized
}

pub fn previews(requests: Vec<PreviewRequest>) -> Result<Value, String> {
    if requests.len() > 128 {
        return Err("Too many preview targets".into());
    }
    // Keep the existing Windows-only preview policy: no automatic permission/portal prompts.
    if !cfg!(windows) || requests.is_empty() {
        return Ok(json!([]));
    }
    let _guard = PREVIEWS.lock().unwrap();
    let windows = xcap::Window::all().map_err(|e| e.to_string())?;
    let mut by_id: std::collections::HashMap<String, (usize, CaptureWindow)> =
        std::collections::HashMap::with_capacity(windows.len());
    for (idx, w) in windows.iter().enumerate() {
        if let Some(meta) = metadata(w) {
            by_id.insert(meta.id.clone(), (idx, meta));
        }
    }
    let mut capture = gsm_capture::Capture::default();
    let mut results = Vec::new();
    for request in requests {
        let Some(&(idx, ref current)) = by_id.get(&request.source.id) else {
            continue;
        };
        if !same_window(&request.source, current) {
            continue;
        }
        let window = &windows[idx];
        let Ok(image) = gsm_capture::window_image(window, &mut capture) else {
            continue;
        };
        // Re-check after acquisition too: windows can close or change title during capture.
        if !metadata(window).is_some_and(|current| same_window(&request.source, &current)) {
            continue;
        }
        let image = image::DynamicImage::ImageRgba8(image)
            .thumbnail(320, 180)
            .to_rgb8();
        let mut bytes = Vec::new();
        if image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 75)
            .encode_image(&image)
            .is_err()
        {
            continue;
        }
        use base64::Engine;
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        results.push(
            json!({"value":request.value,"imageData":format!("data:image/jpeg;base64,{encoded}")}),
        );
    }
    Ok(json!(results))
}

/// Resolve a window's owner without loading a second native addon in Node.
/// Inaccessible or exited processes have no path and are never guessed by name.
#[cfg(windows)]
pub fn process_path(pid: u32) -> Option<String> {
    use windows::{
        core::PWSTR,
        Win32::{
            Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER},
            System::Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut stack_buf = [0u16; 1024];
        let mut length = stack_buf.len() as u32;
        let result = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(stack_buf.as_mut_ptr()),
            &mut length,
        );
        if result.is_ok() {
            let _ = CloseHandle(handle);
            return Some(String::from_utf16_lossy(&stack_buf[..length as usize]));
        }
        let insufficient = result
            .err()
            .is_some_and(|e| e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult());
        if !insufficient {
            let _ = CloseHandle(handle);
            return None;
        }
        let mut heap_buf = vec![0u16; 32768];
        let mut heap_len = heap_buf.len() as u32;
        let retry = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(heap_buf.as_mut_ptr()),
            &mut heap_len,
        );
        let _ = CloseHandle(handle);
        retry.ok()?;
        Some(String::from_utf16_lossy(&heap_buf[..heap_len as usize]))
    }
}

#[cfg(target_os = "linux")]
pub fn process_path(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(target_os = "macos")]
pub fn process_path(pid: u32) -> Option<String> {
    crate::process_probe::process_executable_path(pid).map(|p| p.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_reject_recycled_handles_changed_titles_and_inaccessible_owners() {
        let original = CaptureWindow {
            id: "window:42:7".into(),
            pid: 7,
            title: "月姫".into(),
            process_path: Some("game.exe".into()),
            window_class: "Game".into(),
            minimized: false,
            last_focused_at: None,
        };
        assert!(same_window(&original, &original));
        let mut changed = original.clone();
        changed.pid = 8;
        assert!(!same_window(&original, &changed));
        changed = original.clone();
        changed.title = "Other game".into();
        assert!(!same_window(&original, &changed));
        changed = original.clone();
        changed.process_path = None;
        assert!(!same_window(&original, &changed));
        changed = original.clone();
        changed.minimized = true;
        assert!(!same_window(&original, &changed));
    }

    #[test]
    fn quick_focus_changes_keep_event_order_and_process_identity() {
        let mut history = FocusHistory::default();
        let first = (42, 7);
        let second = (43, 7);
        history.record(first, 200);
        history.record(second, 200);
        history.record(first, 200);
        assert!(history.last_focused_at(first).unwrap() > history.last_focused_at(second).unwrap());
        assert_eq!(history.last_focused_at((42, 8)), None);
    }

    #[test]
    fn resolves_the_actual_process_executable() {
        let expected = std::env::current_exe().unwrap().canonicalize().unwrap();
        let actual = std::path::PathBuf::from(process_path(std::process::id()).unwrap())
            .canonicalize()
            .unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn does_not_guess_an_inaccessible_process() {
        assert_eq!(process_path(u32::MAX), None);
    }
}
