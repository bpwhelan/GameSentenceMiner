use serde_json::Value;
use tauri::WebviewWindow;

pub fn is_wayland_session() -> bool {
    cfg!(target_os = "linux")
        && (std::env::var("XDG_SESSION_TYPE").is_ok_and(|s| s.trim().eq_ignore_ascii_case("wayland"))
            || std::env::var("WAYLAND_DISPLAY").is_ok_and(|s| !s.trim().is_empty()))
}

pub fn uses_wayland_shortcut_portal() -> bool {
    is_wayland_session()
        && !std::env::var("GSM_INPUT_SERVER_BACKEND")
            .is_ok_and(|s| s.trim().eq_ignore_ascii_case("rdev"))
}

#[cfg(windows)]
pub(crate) fn foreground_window_id() -> u64 {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    unsafe { GetForegroundWindow().0 as usize as u64 }
}

#[cfg(windows)]
pub fn is_capture_target_focused(id: u64) -> bool {
    foreground_window_id() == id
}

#[cfg(target_os = "linux")]
pub fn is_capture_target_focused(id: u64) -> bool {
    if is_wayland_session() {
        return false;
    }

    xcap::Window::all().is_ok_and(|windows| {
        windows.iter().any(|window| {
            window.id().is_ok_and(|candidate| u64::from(candidate) == id)
                && window.is_focused().unwrap_or(false)
        })
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_frontmost_pid() -> Option<u32> {
    let app = objc2_app_kit::NSWorkspace::sharedWorkspace().frontmostApplication()?;
    u32::try_from(app.processIdentifier()).ok().filter(|&pid| pid != 0)
}

#[cfg(target_os = "macos")]
pub fn is_capture_pid_focused(pid: u32) -> bool {
    pid != 0 && macos_frontmost_pid() == Some(pid)
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub fn is_capture_pid_focused(_pid: u32) -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn is_capture_target_focused(id: u64) -> bool {
    use objc2_core_foundation::{CFDictionary, CFNumber, CFNumberType, CFString};
    use objc2_core_graphics::{CGWindowListCopyWindowInfo, CGWindowListOption};
    use std::ffi::c_void;

    let Some(frontmost_pid) = macos_frontmost_pid() else {
        return false;
    };
    let Some(windows) = CGWindowListCopyWindowInfo(
        CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements,
        0,
    ) else {
        return false;
    };
    let id_key = CFString::from_str("kCGWindowNumber");
    let pid_key = CFString::from_str("kCGWindowOwnerPID");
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
        let Some(window_number) = read_i32(id_key.as_ref()).and_then(|v| u32::try_from(v).ok())
        else {
            continue;
        };
        if u64::from(window_number) == id {
            return read_i32(pid_key.as_ref())
                .and_then(|v| u32::try_from(v).ok())
                .is_some_and(|owner_pid| owner_pid == frontmost_pid);
        }
    }
    false
}

#[cfg(target_os = "macos")]
pub fn activate_pid(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        .is_some_and(|app| {
            app.activateWithOptions(objc2_app_kit::NSApplicationActivationOptions::empty())
        })
}

pub fn is_foreground_window(window: &WebviewWindow) -> bool {
    // Keyboard focus can be inside a WebView2 child while its top-level
    // overlay HWND still owns the foreground.
    #[cfg(windows)]
    {
        window.hwnd().is_ok_and(|hwnd| is_capture_target_focused(hwnd.0 as usize as u64))
    }
    #[cfg(not(windows))]
    window.is_focused().unwrap_or(false)
}

#[cfg(windows)]
pub fn window_physical_bounds(window: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    use windows::Win32::{
        Foundation::RECT,
        UI::WindowsAndMessaging::{GetWindowRect, IsIconic},
    };
    let hwnd = window.hwnd().ok()?;
    unsafe {
        if IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).ok()?;
        let width = u32::try_from(rect.right - rect.left).ok()?;
        let height = u32::try_from(rect.bottom - rect.top).ok()?;
        Some((rect.left, rect.top, width, height))
    }
}

#[cfg(not(windows))]
pub fn window_physical_bounds(window: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    if is_wayland_session() || window.is_minimized().unwrap_or(false) {
        return None;
    }
    let pos = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some((pos.x, pos.y, size.width, size.height))
}

pub fn set_physical_bounds(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let width = width.max(1);
    let height = height.max(1);
    #[cfg(windows)]
    {
        apply(
            window,
            "setPhysicalBounds",
            &serde_json::json!({
                "x": x,
                "y": y,
                "width": width,
                "height": height,
            }),
        )
    }
    #[cfg(not(windows))]
    {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        let _ = window.set_size(tauri::PhysicalSize::new(width, height));
        Ok(())
    }
}

// GTK, AppKit and window subclasses must be touched on their owning UI thread.
pub fn apply(window: &WebviewWindow, action: &str, value: &Value) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::{
            System::Threading::GetCurrentThreadId,
            UI::WindowsAndMessaging::GetWindowThreadProcessId,
        };
        if let Ok(hwnd) = window.hwnd() {
            if unsafe { GetWindowThreadProcessId(hwnd, None) == GetCurrentThreadId() } {
                return on_main(window, action, value);
            }
        }
    }
    #[cfg(target_os = "linux")]
    if gtk::is_initialized_main_thread() {
        return on_main(window, action, value);
    }
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn pthread_main_np() -> std::ffi::c_int;
        }
        if unsafe { pthread_main_np() != 0 } {
            return on_main(window, action, value);
        }
    }
    let action = action.to_owned();
    let value = value.clone();
    let target = window.clone();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    window
        .run_on_main_thread(move || {
            let _ = tx.send(on_main(&target, &action, &value));
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?
}

#[cfg(target_os = "linux")]
pub fn content_size(window: &WebviewWindow) -> Result<(i32, i32), String> {
    use gtk::prelude::*;
    let target = window.clone();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    window
        .run_on_main_thread(move || {
            let result = target
                .gtk_window()
                .map_err(|e| e.to_string())
                .and_then(|window| {
                    window
                        .child()
                        .map(|child| (child.allocated_width(), child.allocated_height()))
                        .ok_or("Window has no content".into())
                });
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn set_hwnd_physical_bounds(
    hwnd: windows::Win32::Foundation::HWND,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    use windows::Win32::{Foundation::RECT, UI::WindowsAndMessaging::*};
    unsafe {
        if IsIconic(hwnd).as_bool() {
            return Ok(());
        }
        let matches = |rect: RECT| {
            rect.left == x
                && rect.top == y
                && rect.right - rect.left == width
                && rect.bottom - rect.top == height
        };
        let mut current = RECT::default();
        if GetWindowRect(hwnd, &mut current).is_ok() && matches(current) {
            return Ok(());
        }
        let flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
        SetWindowPos(hwnd, None, x, y, width, height, flags).map_err(|e| e.to_string())?;
        // Crossing monitors with different DPIs dispatches WM_DPICHANGED synchronously
        // inside SetWindowPos, where Tao applies Windows's suggested rect. Re-apply
        // once now that the window owns the destination monitor's DPI.
        let mut actual = RECT::default();
        if GetWindowRect(hwnd, &mut actual).is_ok() && !matches(actual) {
            SetWindowPos(hwnd, None, x, y, width, height, flags).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn on_main(window: &WebviewWindow, action: &str, value: &Value) -> Result<(), String> {
    use windows::Win32::{Foundation::COLORREF, Graphics::Gdi::*, UI::WindowsAndMessaging::*};
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    unsafe {
        match action {
            "frameless" => return crate::windows_input::frameless(window),
            "ignoreCursor" => return crate::windows_input::ignore(window, value),
            "setPhysicalBounds" => {
                let x = value["x"]
                    .as_i64()
                    .and_then(|v| i32::try_from(v).ok())
                    .ok_or("Invalid physical x coordinate")?;
                let y = value["y"]
                    .as_i64()
                    .and_then(|v| i32::try_from(v).ok())
                    .ok_or("Invalid physical y coordinate")?;
                let width = value["width"]
                    .as_u64()
                    .and_then(|v| i32::try_from(v).ok())
                    .filter(|&v| v > 0)
                    .ok_or("Invalid physical width")?;
                let height = value["height"]
                    .as_u64()
                    .and_then(|v| i32::try_from(v).ok())
                    .filter(|&v| v > 0)
                    .ok_or("Invalid physical height")?;
                return set_hwnd_physical_bounds(hwnd, x, y, width, height);
            }
            "focus" => {
                crate::windows_input::focus(hwnd);
            }
            "moveTop" => {
                SetWindowPos(
                    hwnd,
                    Some(HWND_TOP),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                )
                .map_err(|e| e.to_string())?;
            }
            "showWithoutActivating" => {
                SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW,
                )
                .map_err(|e| e.to_string())?;
            }
            "blur" => {
                if GetForegroundWindow() == hwnd {
                    let _ = windows::Win32::UI::Input::KeyboardAndMouse::SetActiveWindow(
                        windows::Win32::Foundation::HWND::default(),
                    );
                }
            }
            "opacity" => {
                let alpha = value
                    .as_f64()
                    .ok_or("Opacity must be a number")?
                    .clamp(0.0, 1.0);
                let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
                SetLayeredWindowAttributes(
                    hwnd,
                    COLORREF(0),
                    (alpha * 255.0).round() as u8,
                    LWA_ALPHA,
                )
                .map_err(|e| e.to_string())?;
            }
            "shape" => {
                let rectangles = value.as_array().ok_or("Shape must be an array")?;
                if rectangles.is_empty() {
                    SetWindowRgn(hwnd, None, true);
                    return Ok(());
                }
                let scale = window.scale_factor().map_err(|e| e.to_string())?;
                let region = CreateRectRgn(0, 0, 0, 0);
                for rect in rectangles {
                    let n = |key: &str| rect[key].as_f64().unwrap_or(0.0) * scale;
                    let piece = CreateRectRgn(
                        n("x") as i32,
                        n("y") as i32,
                        (n("x") + n("width")) as i32,
                        (n("y") + n("height")) as i32,
                    );
                    CombineRgn(Some(region), Some(region), Some(piece), RGN_OR);
                    let _ = DeleteObject(piece.into());
                }
                if SetWindowRgn(hwnd, Some(region), true) == 0 {
                    let _ = DeleteObject(region.into());
                    return Err("Could not apply window shape".into());
                }
            }
            "hookMessage" | "unhookMessage" => {
                return windows_hooks::change(
                    window,
                    value.as_u64().ok_or("Invalid window message")? as u32,
                    action == "hookMessage",
                )
            }
            _ => return Err(format!("Unknown window operation: {action}")),
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(crate) fn overlay_pointer(
    window: &WebviewWindow,
) -> Option<crate::overlay_magpie::PointerSample> {
    use gtk::{gdk::ModifierType as Mask, prelude::*};
    let surface = window.gtk_window().ok()?.window()?;
    let mouse = surface.display().default_seat()?.pointer()?;
    let (_, x, y, keys) = surface.device_position(&mouse);
    Some(crate::overlay_magpie::PointerSample {
        x,
        y,
        buttons: u8::from(keys.contains(Mask::BUTTON1_MASK))
            | (u8::from(keys.contains(Mask::BUTTON3_MASK)) << 1)
            | (u8::from(keys.contains(Mask::BUTTON2_MASK)) << 2),
        shift: keys.contains(Mask::SHIFT_MASK),
        ctrl: keys.contains(Mask::CONTROL_MASK),
        alt: keys.contains(Mask::MOD1_MASK),
        meta: keys.contains(Mask::SUPER_MASK),
    })
}

#[cfg(target_os = "linux")]
fn on_main(window: &WebviewWindow, action: &str, value: &Value) -> Result<(), String> {
    use gtk::prelude::*;
    let widget = window.gtk_window().map_err(|e| e.to_string())?;
    match action {
        "overlayLayer" => {
            wayland_layer::configure(&widget, value.as_i64().and_then(|i| i32::try_from(i).ok()))?;
        }
        "focus" => widget.present(),
        "showWithoutActivating" => {
            widget.set_focus_on_map(false);
            widget.show_all();
        }
        "opacity" => widget.set_opacity(
            value
                .as_f64()
                .ok_or("Opacity must be a number")?
                .clamp(0.0, 1.0),
        ),
        "ignoreCursor" => {
            let ignore = value["ignore"] == true;
            // GTK applies this only to pointer input. The WebView keeps its
            // full drawing surface, including popup frames outside OCR boxes.
            let region = gtk::cairo::Region::create();
            if let Some(rects) = value["inputRegions"].as_array().filter(|_| !ignore) {
                let width = f64::from(widget.allocated_width());
                let height = f64::from(widget.allocated_height());
                for rect in rects {
                    let edge = |i: usize, size: f64| rect[i].as_f64().unwrap_or(0.0).clamp(0.0, 1.0) * size;
                    let x = edge(0, width).floor() as i32;
                    let y = edge(1, height).floor() as i32;
                    let right = edge(2, width).ceil() as i32;
                    let bottom = edge(3, height).ceil() as i32;
                    if right > x && bottom > y {
                        region.union_rectangle(&gtk::cairo::RectangleInt::new(x, y, right - x, bottom - y))
                            .map_err(|error| error.to_string())?;
                    }
                }
            }
            widget.input_shape_combine_region((ignore || value["inputRegions"].is_array()).then_some(&region));
            wayland_layer::set_keyboard_input(&widget, !ignore && widget.accepts_focus());
        }
        "shape" => {
            let rectangles = value.as_array().ok_or("Shape must be an array")?;
            let region = gtk::cairo::Region::create();
            if rectangles.is_empty() {
                region
                    .union_rectangle(&gtk::cairo::RectangleInt::new(
                        0,
                        0,
                        widget.allocated_width(),
                        widget.allocated_height(),
                    ))
                    .map_err(|e| e.to_string())?;
            }
            for rect in rectangles {
                let n = |key: &str| rect[key].as_f64().unwrap_or(0.0) as i32;
                region
                    .union_rectangle(&gtk::cairo::RectangleInt::new(
                        n("x"),
                        n("y"),
                        n("width"),
                        n("height"),
                    ))
                    .map_err(|e| e.to_string())?;
            }
            if let Some(surface) = widget.window() {
                surface.shape_combine_region(
                    if rectangles.is_empty() {
                        None
                    } else {
                        Some(&region)
                    },
                    0,
                    0,
                );
                surface.input_shape_combine_region(&region, 0, 0);
            }
        }
        _ => {
            return Err(format!(
                "Windows message hooks are unavailable on Linux: {action}"
            ))
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn overlay_pointer(
    window: &WebviewWindow,
) -> Option<crate::overlay_magpie::PointerSample> {
    use objc2_app_kit::{NSEvent, NSEventModifierFlags as Mask, NSWindow};
    let pointer = window.ns_window().ok()?;
    let native = unsafe { &*(pointer as *const NSWindow) };
    let point = native.mouseLocationOutsideOfEventStream();
    let keys = NSEvent::modifierFlags_class();
    Some(crate::overlay_magpie::PointerSample {
        x: point.x.floor() as i32,
        // The frameless window fills its content rect. AppKit counts up from the bottom.
        y: (native.frame().size.height - point.y).floor() as i32,
        buttons: NSEvent::pressedMouseButtons() as u8,
        shift: keys.contains(Mask::Shift),
        ctrl: keys.contains(Mask::Control),
        alt: keys.contains(Mask::Option),
        meta: keys.contains(Mask::Command),
    })
}

#[cfg(target_os = "macos")]
fn on_main(window: &WebviewWindow, action: &str, value: &Value) -> Result<(), String> {
    let pointer = window.ns_window().map_err(|e| e.to_string())?;
    let native = unsafe { &*(pointer as *const objc2_app_kit::NSWindow) };
    match action {
        "showWithoutActivating" => native.orderFrontRegardless(),
        "opacity" => native.setAlphaValue(value.as_f64().ok_or("Opacity must be a number")?.clamp(0.0, 1.0)),
        "ignoreCursor" => native.setIgnoresMouseEvents(value["ignore"].as_bool().unwrap_or(false)),
        "focus" => {
            if let Some(mtm) = objc2::MainThreadMarker::new() {
                objc2_app_kit::NSApplication::sharedApplication(mtm).activate();
            }
            native.makeKeyAndOrderFront(None);
            let webview: &tauri::Webview = window.as_ref();
            let _ = webview.set_focus();
        }
        "blur" => native.resignKeyWindow(),
        "moveTop" => native.orderFrontRegardless(),
        "frameless" => {
            native.setLevel(objc2_app_kit::NSScreenSaverWindowLevel);
            native.setCollectionBehavior(
                objc2_app_kit::NSWindowCollectionBehavior::CanJoinAllSpaces
                    | objc2_app_kit::NSWindowCollectionBehavior::FullScreenAuxiliary,
            );
        }
        _ => return Err(format!("Window operation is unavailable on macOS: {action}")),
    }
    Ok(())
}

#[cfg(windows)]
mod windows_hooks {
    use super::*;
    use std::{
        collections::{HashMap, HashSet},
        sync::{Mutex, OnceLock},
    };
    use tauri::Manager;
    use windows::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::Threading::GetCurrentThreadId,
        UI::{
            Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                ChangeWindowMessageFilterEx, DispatchMessageW, GetDesktopWindow, GetMessageW,
                PeekMessageW, PostThreadMessageW, TranslateMessage, EVENT_OBJECT_REORDER,
                MSG, MSGFLT_ALLOW, PM_NOREMOVE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
                WM_NCDESTROY, WM_QUIT, WM_USER,
            },
        },
    };
    struct Hook {
        app: tauri::AppHandle,
        label: String,
        messages: HashSet<u32>,
    }
    #[derive(Default)]
    struct HookRegistry {
        entries: HashMap<usize, Hook>,
        reorder_thread: u32,
        reorder_started: bool,
    }
    static HOOKS: OnceLock<Mutex<HookRegistry>> = OnceLock::new();
    const SUBCLASS_ID: usize = 0x47534d;

    fn ensure_reorder_thread(registry: &mut HookRegistry) {
        if registry.reorder_started || registry.entries.is_empty() {
            return;
        }
        registry.reorder_started = true;
        if std::thread::Builder::new()
            .name("gsm-reorder-hook".into())
            .spawn(run_reorder_thread)
            .is_err()
        {
            registry.reorder_started = false;
        }
    }

    fn stop_reorder_thread_if_idle(registry: &mut HookRegistry) {
        if registry.entries.is_empty() && registry.reorder_thread != 0 {
            let tid = registry.reorder_thread;
            registry.reorder_thread = 0;
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }

    fn run_reorder_thread() {
        unsafe {
            let mut msg = MSG::default();
            let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
        }
        let tid = unsafe { GetCurrentThreadId() };
        {
            let Some(all) = HOOKS.get() else { return };
            let mut registry = all.lock().unwrap();
            if registry.entries.is_empty() {
                registry.reorder_started = false;
                registry.reorder_thread = 0;
                return;
            }
            registry.reorder_thread = tid;
        }
        let hook = unsafe {
            SetWinEventHook(
                EVENT_OBJECT_REORDER,
                EVENT_OBJECT_REORDER,
                None,
                Some(reordered),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
        };
        if !hook.0.is_null() {
            loop {
                let mut msg = MSG::default();
                let status = unsafe { GetMessageW(&mut msg, None, 0, 0) };
                if status.0 <= 0 {
                    break;
                }
                unsafe {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            unsafe {
                let _ = UnhookWinEvent(hook);
            }
        }
        if let Some(all) = HOOKS.get() {
            let mut registry = all.lock().unwrap();
            if registry.reorder_thread == tid {
                registry.reorder_thread = 0;
            }
            registry.reorder_started = false;
            ensure_reorder_thread(&mut registry);
        }
    }

    pub fn change(window: &WebviewWindow, message: u32, enable: bool) -> Result<(), String> {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?;
        let mut registry = HOOKS.get_or_init(Default::default).lock().unwrap();
        if enable {
            unsafe {
                SetWindowSubclass(hwnd, Some(callback), SUBCLASS_ID, 0)
                    .ok()
                    .map_err(|e| e.to_string())?;
                ChangeWindowMessageFilterEx(hwnd, message, MSGFLT_ALLOW, None)
                    .map_err(|e| e.to_string())?;
            }
            registry
                .entries
                .entry(hwnd.0 as usize)
                .or_insert_with(|| Hook {
                    app: window.app_handle().clone(),
                    label: window.label().into(),
                    messages: HashSet::new(),
                })
                .messages
                .insert(message);
            ensure_reorder_thread(&mut registry);
        } else if let Some(hook) = registry.entries.get_mut(&(hwnd.0 as usize)) {
            hook.messages.remove(&message);
            if hook.messages.is_empty() {
                registry.entries.remove(&(hwnd.0 as usize));
                unsafe {
                    let _ = RemoveWindowSubclass(hwnd, Some(callback), SUBCLASS_ID);
                }
                stop_reorder_thread_if_idle(&mut registry);
            }
        }
        Ok(())
    }
    unsafe extern "system" fn callback(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _: usize,
        _: usize,
    ) -> LRESULT {
        let matched = if let Some(all) = HOOKS.get() {
            let mut registry = all.lock().unwrap();
            let hit = registry
                .entries
                .get(&(hwnd.0 as usize))
                .filter(|hook| hook.messages.contains(&message))
                .map(|hook| (hook.app.clone(), hook.label.clone()));
            if message == WM_NCDESTROY {
                registry.entries.remove(&(hwnd.0 as usize));
                let _ = RemoveWindowSubclass(hwnd, Some(callback), SUBCLASS_ID);
                stop_reorder_thread_if_idle(&mut registry);
            }
            hit
        } else {
            None
        };
        if let Some((app, label)) = matched {
            let wparam_str = wparam.0.to_string();
            let lparam_str = (lparam.0 as usize).to_string();
            if let Some(oh) = app.try_state::<crate::overlay_host::OverlayHost>() {
                oh.handle_window_event_or_message(
                    &app,
                    &label,
                    message,
                    &wparam_str,
                    &lparam_str,
                    None,
                );
            }
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }
    unsafe extern "system" fn reordered(
        _: HWINEVENTHOOK,
        _: u32,
        hwnd: HWND,
        object: i32,
        child: i32,
        _: u32,
        _: u32,
    ) {
        if hwnd != GetDesktopWindow() || object != -4 || child != 0 {
            return;
        }
        let matched: Vec<(tauri::AppHandle, String)> = if let Some(hooks) = HOOKS.get() {
            hooks
                .lock()
                .unwrap()
                .entries
                .values()
                .map(|hook| (hook.app.clone(), hook.label.clone()))
                .collect()
        } else {
            Vec::new()
        };
        for (app, label) in matched {
            if let Some(oh) = app.try_state::<crate::overlay_host::OverlayHost>() {
                oh.handle_window_event_or_message(&app, &label, 0, "", "", Some("native-reorder"));
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod wayland_layer;

#[cfg(all(test, windows))]
mod tests {
    use super::set_hwnd_physical_bounds;
    use windows::{
        core::w,
        Win32::{
            Foundation::RECT,
            UI::WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, GetWindowRect, IsIconic, ShowWindow,
                SW_SHOWMINNOACTIVE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
            },
        },
    };

    #[test]
    fn set_hwnd_physical_bounds_moves_and_resizes_atomically_and_skips_minimized() {
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!("GSM Overlay Bounds Fixture"),
                WS_POPUP,
                40,
                40,
                200,
                150,
                None,
                None,
                None,
                None,
            )
            .unwrap();

            set_hwnd_physical_bounds(hwnd, 120, 90, 480, 320).unwrap();
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).unwrap();
            assert_eq!(
                (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top),
                (120, 90, 480, 320)
            );

            // Idempotent re-application keeps exact bounds.
            set_hwnd_physical_bounds(hwnd, 120, 90, 480, 320).unwrap();
            GetWindowRect(hwnd, &mut rect).unwrap();
            assert_eq!(
                (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top),
                (120, 90, 480, 320)
            );

            // Minimized windows stay minimized and are not forcibly restored.
            let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            assert!(IsIconic(hwnd).as_bool());
            set_hwnd_physical_bounds(hwnd, 10, 10, 300, 200).unwrap();
            assert!(IsIconic(hwnd).as_bool());

            DestroyWindow(hwnd).unwrap();
        }
    }
}
