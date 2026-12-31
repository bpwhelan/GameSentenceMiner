//! Windows input ownership is separate from visibility and foreground focus.
//! Rebuilding Tao window styles to change passthrough recreates the composited
//! surface and can flash the desktop. Keep that surface and change only hit testing.
use crate::overlay_host::OverlayHost;
use crate::overlay_magpie::{sample_pointer, PointerSample};
use crate::overlay_pointer::{PointerPacer, IDLE_INTERVAL};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::*,
            Gdi::{
                EnumDisplaySettingsW, GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow,
                ScreenToClient, DEVMODEW, ENUM_CURRENT_SETTINGS, HMONITOR, MONITORINFO,
                MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
            },
        },
        System::Threading::{AttachThreadInput, GetCurrentThreadId},
        UI::{
            HiDpi::GetDpiForWindow,
            Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
};

const SUBCLASS: usize = 0x47534d49;
const DRAG_SUBCLASS: usize = 0x47534d44;
const DRAG_FLUSH_TIMER: usize = 0x47534d45;
const TIMER: usize = 0x47534d50;
const DEFAULT_DRAG_REFRESH_HZ: u32 = 120;
const MIN_DRAG_INTERVAL_US: u64 = 2_000;
const MAX_DRAG_INTERVAL_US: u64 = 12_000;
const MONITOR_RECHECK_INTERVAL: Duration = Duration::from_millis(200);
struct InputState {
    app: tauri::AppHandle,
    label: String,
    ignore: bool,
    forward: bool,
    lookup_polling: bool,
    recent_text_until: Option<tokio::sync::watch::Receiver<Option<Instant>>>,
    frameless: bool,
    layered: bool,
    pointer: PointerPacer<ViewportPointer>,
    timer_ms: Option<u32>,
}

#[derive(Clone, PartialEq)]
struct ViewportPointer {
    sample: PointerSample,
    x: f64,
    y: f64,
}
static WINDOWS: OnceLock<Mutex<HashMap<usize, InputState>>> = OnceLock::new();

fn install(window: &WebviewWindow) -> Result<HWND, String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    unsafe {
        SetWindowSubclass(hwnd, Some(callback), SUBCLASS, 0)
            .ok()
            .map_err(|e| e.to_string())?;
    }
    WINDOWS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .entry(hwnd.0 as usize)
        .or_insert_with(|| InputState {
            app: window.app_handle().clone(),
            label: window.label().into(),
            ignore: false,
            forward: false,
            lookup_polling: false,
            recent_text_until: None,
            frameless: false,
            layered: false,
            pointer: PointerPacer::default(),
            timer_ms: None,
        });
    Ok(hwnd)
}

pub fn frameless(window: &WebviewWindow) -> Result<(), String> {
    let hwnd = install(window)?;
    WINDOWS
        .get()
        .unwrap()
        .lock()
        .unwrap()
        .get_mut(&(hwnd.0 as usize))
        .unwrap()
        .frameless = true;
    unsafe {
        // Windows 11 otherwise outlines even transparent fullscreen overlays.
        // Older Windows may not support these attributes.
        let square = DWMWCP_DONOTROUND;
        let no_border: u32 = 0xfffffffe; // DWMWA_COLOR_NONE
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &square as *const _ as _,
            4,
        );
        let _ = DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, &no_border as *const _ as _, 4);
        let no_frame = DWMNCRP_DISABLED;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_NCRENDERING_POLICY,
            &no_frame as *const _ as _,
            4,
        );
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        SetWindowLongPtrW(
            hwnd,
            GWL_STYLE,
            style & !((WS_CAPTION | WS_THICKFRAME).0 as isize),
        );
        SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Runs on the actual HWND's UI thread, not the Node service's thread. No
// simulated Alt key and no repeated focus change when already foreground.
pub unsafe fn focus(hwnd: HWND) {
    if !IsWindowVisible(hwnd).as_bool() {
        return;
    }
    let current = GetCurrentThreadId();
    let target = GetWindowThreadProcessId(hwnd, None);
    if IsIconic(hwnd).as_bool() {
        if target == current {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        } else {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
        }
    }
    if GetForegroundWindow() == hwnd {
        return;
    }
    let foreground = GetWindowThreadProcessId(GetForegroundWindow(), None);
    let attached = foreground != 0
        && foreground != current
        && AttachThreadInput(current, foreground, true).as_bool();
    let _ = BringWindowToTop(hwnd);
    let _ = SetForegroundWindow(hwnd);
    if attached {
        let _ = AttachThreadInput(current, foreground, false);
    }
    if GetForegroundWindow() != hwnd && target == current {
        let was_topmost =
            (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST.0 as isize) != 0;
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        if !was_topmost {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_NOTOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
            );
        }
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
    }
}

pub fn ignore(window: &WebviewWindow, value: &Value) -> Result<(), String> {
    let hwnd = install(window)?;
    let ignore = value["ignore"].as_bool().unwrap_or(false);
    let forward = value["forward"].as_bool().unwrap_or(false);
    unsafe {
        {
            let mut windows = WINDOWS.get().unwrap().lock().unwrap();
            let state = windows.get_mut(&(hwnd.0 as usize)).unwrap();
            let lookup_polling = value["lookupPolling"] == true;
            // A newly revealed overlay needs a hit test even for a stationary mouse.
            if state.forward != forward || (lookup_polling && !state.lookup_polling) {
                state.pointer = PointerPacer::default();
            }
            state.ignore = ignore;
            state.forward = forward;
            state.lookup_polling = lookup_polling;
            if value["pollAfterText"] == true {
                if state.recent_text_until.is_none() {
                    state.recent_text_until = window
                        .try_state::<OverlayHost>()
                        .map(|host| host.recent_text_deadline());
                }
            } else {
                state.recent_text_until = None;
            }
            state.layered = true;
        }
        let before = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let after = (before | WS_EX_LAYERED.0 as isize) & !(WS_EX_TRANSPARENT.0 as isize)
            | if ignore {
                WS_EX_TRANSPARENT.0 as isize
            } else {
                0
            };
        if before != after {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, after);
        }
        if before & WS_EX_LAYERED.0 as isize == 0 {
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA)
                .map_err(|e| e.to_string())?;
        }
        sync_pointer_timer(hwnd)?;
    }
    Ok(())
}

// Call only on the HWND's UI thread. Idempotent updates avoid postponing a timer
// on every ownership reply. Hidden/minimized/disabled overlays have no timer.
unsafe fn sync_pointer_timer(hwnd: HWND) -> Result<(), String> {
    let visible = IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool();
    let mut windows = WINDOWS.get().unwrap().lock().unwrap();
    let Some(state) = windows.get_mut(&(hwnd.0 as usize)) else {
        return Ok(());
    };
    let next = (state.forward && visible).then(|| {
        let until = state.recent_text_until.as_ref().and_then(|rx| *rx.borrow());
        state
            .pointer
            .interval(Instant::now(), state.lookup_polling, until)
            .as_millis() as u32
    });
    if state.timer_ms == next {
        return Ok(());
    }
    if let Some(interval) = next {
        if SetTimer(Some(hwnd), TIMER, interval, None) == 0 {
            return Err("Could not start mouse forwarding".into());
        }
    } else {
        let _ = KillTimer(Some(hwnd), TIMER);
        state.pointer = PointerPacer::default();
    }
    state.timer_ms = next;
    Ok(())
}

unsafe fn forward_pointer(hwnd: HWND) {
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
        return;
    }
    let Some(sample) = sample_pointer() else {
        return;
    };
    let mut position = POINT {
        x: sample.x,
        y: sample.y,
    };
    if !ScreenToClient(hwnd, &mut position).as_bool() {
        return;
    }
    let scale = GetDpiForWindow(hwnd).max(96) as f64 / 96.0;
    let origin_x = sample.x - position.x;
    let origin_y = sample.y - position.y;
    let point = ViewportPointer {
        sample,
        x: position.x as f64 / scale,
        y: position.y as f64 / scale,
    };
    let notification = WINDOWS.get().and_then(|windows| {
        let mut windows = windows.lock().unwrap();
        let state = windows.get_mut(&(hwnd.0 as usize))?;
        let now = Instant::now();
        if !state.forward || !state.pointer.observe(point.clone(), now) {
            return None;
        }
        state.pointer.published(now);
        Some((state.app.clone(), state.label.clone()))
    });
    // No JSON allocations or WebView calls on unchanged high-frequency ticks.
    if let Some((app, label)) = notification {
        if let Some(host) = app.try_state::<crate::overlay_host::OverlayHost>() {
            host.handle_window_pointer(
                &app,
                &label,
                &json!({
                    "x": point.x, "y": point.y,
                    "screenX": point.sample.x, "screenY": point.sample.y,
                    "originX": origin_x, "originY": origin_y,
                    "scale": scale,
                    "buttons": point.sample.buttons,
                    "shiftKey": point.sample.shift, "ctrlKey": point.sample.ctrl,
                    "altKey": point.sample.alt, "metaKey": point.sample.meta,
                }),
            );
        }
    }
}

pub(crate) fn wake_idle_pointer(window: &WebviewWindow) {
    if forwarding_interval(window) != Some(IDLE_INTERVAL.as_millis() as u32) {
        return;
    }
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(hwnd) = target.hwnd() {
            unsafe {
                let _ = sync_pointer_timer(hwnd);
            }
        }
    });
}

pub(crate) fn forwarding_interval(window: &WebviewWindow) -> Option<u32> {
    let hwnd = window.hwnd().ok()?;
    WINDOWS
        .get()?
        .lock()
        .ok()?
        .get(&(hwnd.0 as usize))?
        .timer_ms
}

unsafe extern "system" fn callback(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if matches!(message, WM_NCPAINT | WM_NCACTIVATE) {
        let frameless = WINDOWS.get().is_some_and(|windows| {
            windows
                .lock()
                .unwrap()
                .get(&(hwnd.0 as usize))
                .is_some_and(|state| state.frameless)
        });
        if frameless {
            // No intermediate non-client paint while Windows activates/reveals
            // the full-screen transparent HWND.
            return LRESULT(if message == WM_NCACTIVATE { 1 } else { 0 });
        }
    }
    if message == WM_NCDESTROY {
        if let Some(windows) = WINDOWS.get() {
            windows.lock().unwrap().remove(&(hwnd.0 as usize));
        }
        let _ = KillTimer(Some(hwnd), TIMER);
        let _ = RemoveWindowSubclass(hwnd, Some(callback), SUBCLASS);
    } else if message == WM_STYLECHANGING {
        if let Some(state) = WINDOWS
            .get()
            .and_then(|windows| windows.lock().ok())
            .and_then(|windows| {
                windows
                    .get(&(hwnd.0 as usize))
                    .map(|state| (state.ignore, state.layered, state.frameless))
            })
        {
            // Other legitimate window changes must preserve the surface too.
            let style = &mut *(lparam.0 as *mut STYLESTRUCT);
            if wparam.0 as i32 == GWL_EXSTYLE.0 && state.1 {
                style.styleNew = (style.styleNew | WS_EX_LAYERED.0) & !WS_EX_TRANSPARENT.0
                    | if state.0 { WS_EX_TRANSPARENT.0 } else { 0 };
            }
            if wparam.0 as i32 == GWL_STYLE.0 && state.2 {
                style.styleNew &= !(WS_CAPTION | WS_THICKFRAME).0;
            }
        }
    } else if message == WM_TIMER && wparam.0 == TIMER {
        forward_pointer(hwnd);
        let _ = sync_pointer_timer(hwnd);
        return LRESULT(0);
    }
    let result = DefSubclassProc(hwnd, message, wparam, lparam);
    if matches!(message, WM_WINDOWPOSCHANGED | WM_SIZE) {
        let _ = sync_pointer_timer(hwnd);
    }
    result
}

fn drag_move_interval_for_hz(hz: u32) -> Duration {
    // Target ~1.33x the display refresh rate (0.75 frame period) so at least one real
    // SetWindowPos move lands inside every VBlank without phase-beat stutter, while
    // eliminating ~80-95% of redundant 1000Hz-8000Hz sub-frame DWM/win32k commits.
    let effective_hz = if hz <= 1 { DEFAULT_DRAG_REFRESH_HZ } else { hz };
    let micros = (750_000 / u64::from(effective_hz)).clamp(MIN_DRAG_INTERVAL_US, MAX_DRAG_INTERVAL_US);
    Duration::from_micros(micros)
}

fn drag_flush_timer_ms(interval: Duration) -> u32 {
    (interval.as_micros().div_ceil(1_000) as u32).max(4)
}

fn is_pure_move(flags: SET_WINDOW_POS_FLAGS) -> bool {
    const REQUIRED: u32 = SWP_NOSIZE.0 | SWP_NOZORDER.0;
    const FORBIDDEN: u32 =
        SWP_NOMOVE.0 | SWP_SHOWWINDOW.0 | SWP_HIDEWINDOW.0 | SWP_FRAMECHANGED.0;
    (flags.0 & REQUIRED) == REQUIRED && (flags.0 & FORBIDDEN) == 0
}

fn point_in_rect(rect: RECT, x: i32, y: i32) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

unsafe fn monitor_pacing(monitor: HMONITOR) -> (isize, Duration, Option<RECT>) {
    if monitor.is_invalid() {
        return (0, drag_move_interval_for_hz(DEFAULT_DRAG_REFRESH_HZ), None);
    }
    let mut info = MONITORINFOEXW {
        monitorInfo: MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFOEXW>() as u32,
            ..Default::default()
        },
        ..Default::default()
    };
    if !GetMonitorInfoW(monitor, &mut info.monitorInfo as *mut MONITORINFO).as_bool() {
        return (
            monitor.0 as isize,
            drag_move_interval_for_hz(DEFAULT_DRAG_REFRESH_HZ),
            None,
        );
    }
    let mut mode = DEVMODEW {
        dmSize: std::mem::size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    let hz = if EnumDisplaySettingsW(
        PCWSTR(info.szDevice.as_ptr()),
        ENUM_CURRENT_SETTINGS,
        &mut mode,
    )
    .as_bool()
    {
        mode.dmDisplayFrequency
    } else {
        DEFAULT_DRAG_REFRESH_HZ
    };
    (
        monitor.0 as isize,
        drag_move_interval_for_hz(hz),
        Some(info.monitorInfo.rcMonitor),
    )
}

unsafe fn monitor_pacing_for_window(hwnd: HWND) -> (isize, Duration, Option<RECT>) {
    monitor_pacing(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST))
}

struct DragThrottleState {
    in_sizemove: Cell<bool>,
    notified_start: Cell<bool>,
    flushing_pos: Cell<bool>,
    flush_timer_armed: Cell<bool>,
    saw_settled_pos: Cell<bool>,
    monitor_handle: Cell<isize>,
    move_interval: Cell<Duration>,
    monitor_rect: Cell<Option<RECT>>,
    last_monitor_check: Cell<Option<Instant>>,
    last_move_commit: Cell<Option<Instant>>,
    last_committed_pos: Cell<Option<(i32, i32)>>,
    pending_pos: Cell<Option<(i32, i32)>>,
    deferred_windowpos: Cell<Option<WINDOWPOS>>,
    deferred_move: Cell<Option<(usize, isize)>>,
}

impl Default for DragThrottleState {
    fn default() -> Self {
        Self {
            in_sizemove: Cell::new(false),
            notified_start: Cell::new(false),
            flushing_pos: Cell::new(false),
            flush_timer_armed: Cell::new(false),
            saw_settled_pos: Cell::new(false),
            monitor_handle: Cell::new(0),
            move_interval: Cell::new(drag_move_interval_for_hz(DEFAULT_DRAG_REFRESH_HZ)),
            monitor_rect: Cell::new(None),
            last_monitor_check: Cell::new(None),
            last_move_commit: Cell::new(None),
            last_committed_pos: Cell::new(None),
            pending_pos: Cell::new(None),
            deferred_windowpos: Cell::new(None),
            deferred_move: Cell::new(None),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum TimerDirective {
    Keep,
    Arm(u32),
    Disarm,
}

#[derive(Debug, PartialEq, Eq)]
enum ChangingDecision {
    Forward { timer: TimerDirective },
    ReturnZero { timer: TimerDirective },
}

#[derive(Debug, PartialEq, Eq)]
enum ChangedDecision {
    Forward,
    ForwardAndMarkStarted,
    ReturnZero,
}

#[derive(Debug, PartialEq, Eq)]
enum DragAction {
    Forward,
    Return(isize),
}

struct ExitFlush {
    pending_pos: Option<(i32, i32)>,
    deferred_windowpos: Option<WINDOWPOS>,
    deferred_move: Option<(usize, isize)>,
    disarm_timer: bool,
}

impl DragThrottleState {
    fn set_monitor_pacing(&self, handle: isize, interval: Duration, rect: Option<RECT>) {
        self.monitor_handle.set(handle);
        self.move_interval.set(interval);
        self.monitor_rect.set(rect);
    }

    fn should_check_monitor(&self, x: i32, y: i32, now: Instant) -> bool {
        if !self
            .monitor_rect
            .get()
            .is_some_and(|rect| !point_in_rect(rect, x, y))
        {
            return false;
        }
        if self
            .last_monitor_check
            .get()
            .is_some_and(|last| now.saturating_duration_since(last) < MONITOR_RECHECK_INTERVAL)
        {
            return false;
        }
        self.last_monitor_check.set(Some(now));
        true
    }

    fn begin_sizemove(&self, handle: isize, interval: Duration, rect: Option<RECT>) -> bool {
        self.in_sizemove.set(true);
        self.notified_start.set(false);
        self.flushing_pos.set(false);
        self.last_monitor_check.set(None);
        self.last_move_commit.set(None);
        self.last_committed_pos.set(None);
        self.pending_pos.set(None);
        self.deferred_windowpos.set(None);
        self.deferred_move.set(None);
        self.set_monitor_pacing(handle, interval, rect);
        self.flush_timer_armed.replace(false)
    }

    fn on_dpi_changed(&self, handle: isize, interval: Duration, rect: Option<RECT>) -> bool {
        if self.in_sizemove.get() {
            // Let Tao's SetWindowPos inside WM_DPICHANGED sync WebView2 immediately.
            self.notified_start.set(false);
            self.last_monitor_check.set(None);
            self.last_move_commit.set(None);
            self.last_committed_pos.set(None);
            self.pending_pos.set(None);
            self.set_monitor_pacing(handle, interval, rect);
            return self.flush_timer_armed.replace(false);
        }
        false
    }

    fn on_windowposchanging(
        &self,
        wp: &mut WINDOWPOS,
        now: Instant,
        can_bypass_tao: impl FnOnce() -> bool,
    ) -> ChangingDecision {
        if !self.in_sizemove.get() {
            return ChangingDecision::Forward {
                timer: TimerDirective::Keep,
            };
        }
        if !is_pure_move(wp.flags) {
            // Resizes, Aero Snap/unmaximize, show/hide, z-order, or frame changes always pass
            // straight through and supersede any skipped pure move.
            self.pending_pos.set(None);
            self.deferred_windowpos.set(None);
            self.last_committed_pos.set(None);
            let timer = if self.flush_timer_armed.replace(false) {
                TimerDirective::Disarm
            } else {
                TimerDirective::Keep
            };
            return ChangingDecision::Forward { timer };
        }

        let pos = (wp.x, wp.y);
        if self.last_committed_pos.get() == Some(pos) {
            wp.flags |= SWP_NOMOVE;
            self.pending_pos.set(None);
            let timer = if self.flush_timer_armed.replace(false) {
                TimerDirective::Disarm
            } else {
                TimerDirective::Keep
            };
            return ChangingDecision::ReturnZero { timer };
        }

        let should_commit = !self.notified_start.get()
            || self.flushing_pos.get()
            || self
                .last_move_commit
                .get()
                .is_none_or(|last| now.saturating_duration_since(last) >= self.move_interval.get());

        if should_commit {
            self.last_move_commit.set(Some(now));
            self.last_committed_pos.set(Some(pos));
            self.pending_pos.set(None);
            let timer = if self.flush_timer_armed.replace(false) {
                TimerDirective::Disarm
            } else {
                TimerDirective::Keep
            };
            // On non-fullscreen windows (WS_CAPTION present), Tao's WM_WINDOWPOSCHANGING handler
            // does nothing except trigger RedrawWindow(thread_msg_target, RDW_INTERNALPAINT) and
            // lock window_state. Returning 0 here avoids waking Tao's paint flush on every move.
            if can_bypass_tao() {
                ChangingDecision::ReturnZero { timer }
            } else {
                ChangingDecision::Forward { timer }
            }
        } else {
            // Skip sub-frame SetWindowPos commits between display refreshes so 1000Hz+ mice do
            // not burn kernel CPU moving the window faster than DWM can present it. Arm a
            // one-shot timer so stopping mid-drag still settles to the exact cursor pixel.
            wp.flags |= SWP_NOMOVE;
            self.pending_pos.set(Some(pos));
            let timer = if !self.flush_timer_armed.replace(true) {
                TimerDirective::Arm(drag_flush_timer_ms(self.move_interval.get()))
            } else {
                TimerDirective::Keep
            };
            ChangingDecision::ReturnZero { timer }
        }
    }

    fn on_windowposchanged(&self, wp: WINDOWPOS) -> ChangedDecision {
        if !self.in_sizemove.get() {
            self.saw_settled_pos.set(true);
            return ChangedDecision::Forward;
        }
        if !is_pure_move(wp.flags) {
            self.deferred_windowpos.set(None);
            self.deferred_move.set(None);
            return ChangedDecision::Forward;
        }
        self.last_committed_pos.set(Some((wp.x, wp.y)));
        if !self.notified_start.get() {
            // Forward the first real move so Tao receives Moved and DefWindowProcW synthesizes
            // WM_MOVE to dismiss any open WebView2 popup. Mark notified_start after forwarding so
            // the synchronous WM_MOVE inside DefWindowProcW is also forwarded.
            self.deferred_windowpos.set(None);
            self.deferred_move.set(None);
            ChangedDecision::ForwardAndMarkStarted
        } else {
            // Suppress Tao's per-step RedrawWindow + WindowEvent::Moved JSON dispatch +
            // flush_paint_messages across all owned windows, and skip DefWindowProcW's synthetic
            // WM_MOVE. Replayed once with Windows' exact WINDOWPOS flags on WM_EXITSIZEMOVE.
            self.deferred_windowpos.set(Some(wp));
            ChangedDecision::ReturnZero
        }
    }

    fn on_flush_timer(&self) -> Option<(i32, i32)> {
        self.flush_timer_armed.set(false);
        if !self.in_sizemove.get() {
            self.pending_pos.set(None);
            return None;
        }
        let pos = self.pending_pos.take()?;
        (self.last_committed_pos.get() != Some(pos)).then_some(pos)
    }

    fn on_exit_sizemove(&self) -> ExitFlush {
        self.in_sizemove.set(false);
        self.notified_start.set(false);
        self.flushing_pos.set(false);
        self.last_move_commit.set(None);
        let last_committed = self.last_committed_pos.take();
        let pending_pos = self
            .pending_pos
            .take()
            .filter(|pos| last_committed != Some(*pos));
        let deferred_windowpos = self.deferred_windowpos.take();
        let deferred_move = self.deferred_move.take();
        let disarm_timer = self.flush_timer_armed.replace(false);
        ExitFlush {
            pending_pos,
            deferred_windowpos,
            deferred_move,
            disarm_timer,
        }
    }

    fn on_message(&self, message: u32, wparam: usize, lparam: isize) -> DragAction {
        match message {
            // wry calls ICoreWebView2Controller::NotifyParentWindowPositionChanged on both
            // WM_MOVING (before SetWindowPos, with stale coordinates) and WM_MOVE. Absorbing
            // WM_MOVING eliminates the redundant stale COM round-trip; Tao does not handle it
            // and DefWindowProcW simply returns TRUE (1).
            WM_MOVING => DragAction::Return(1),
            WM_MOVE if self.in_sizemove.get() => {
                if !self.notified_start.get() {
                    // Forward the first real move in the modal loop so WebView2 immediately
                    // dismisses any open <select>/tooltip/IME popup.
                    self.notified_start.set(true);
                    self.deferred_move.set(None);
                    DragAction::Forward
                } else {
                    // Fallback if WM_MOVE arrives directly without our WM_WINDOWPOSCHANGED path.
                    self.deferred_move.set(Some((wparam, lparam)));
                    DragAction::Return(0)
                }
            }
            _ => DragAction::Forward,
        }
    }
}

unsafe fn apply_drag_timer(hwnd: HWND, directive: TimerDirective) {
    match directive {
        TimerDirective::Keep => {}
        TimerDirective::Arm(ms) => {
            let _ = SetTimer(Some(hwnd), DRAG_FLUSH_TIMER, ms, None);
        }
        TimerDirective::Disarm => {
            let _ = KillTimer(Some(hwnd), DRAG_FLUSH_TIMER);
        }
    }
}

/// Optimize Win32 modal window dragging (`WM_ENTERSIZEMOVE`..`WM_EXITSIZEMOVE`) for Tauri/WebView2:
/// - Absorbs redundant `WM_MOVING` and defers WebView2 `NotifyParentWindowPositionChanged` until drop.
/// - Coalesces `WM_WINDOWPOSCHANGING`/`WM_WINDOWPOSCHANGED` to avoid per-step Tao `RedrawWindow`,
///   `WindowEvent::Moved`, and multi-window `flush_paint_messages` overhead.
/// - Paces sub-frame pure-move `SetWindowPos` commits to match the display refresh rate so
///   high-polling-rate mice do not saturate kernel/DWM CPU between VBlanks.
/// Must be called on the window's owning UI thread after wry has attached its subclass.
pub fn optimize_drag(window: &tauri::Window) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    unsafe {
        let mut existing = 0usize;
        if GetWindowSubclass(
            hwnd,
            Some(drag_callback),
            DRAG_SUBCLASS,
            Some(&mut existing),
        )
        .as_bool()
        {
            return;
        }
        let state = Box::into_raw(Box::new(DragThrottleState::default())) as usize;
        if !SetWindowSubclass(hwnd, Some(drag_callback), DRAG_SUBCLASS, state).as_bool() {
            drop(Box::from_raw(state as *mut DragThrottleState));
        }
    }
}

unsafe extern "system" fn drag_callback(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    ref_data: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        if ref_data != 0 {
            let state = &*(ref_data as *const DragThrottleState);
            if state.flush_timer_armed.replace(false) {
                let _ = KillTimer(Some(hwnd), DRAG_FLUSH_TIMER);
            }
        }
        let _ = RemoveWindowSubclass(hwnd, Some(drag_callback), DRAG_SUBCLASS);
        let result = DefSubclassProc(hwnd, message, wparam, lparam);
        if ref_data != 0 {
            drop(Box::from_raw(ref_data as *mut DragThrottleState));
        }
        return result;
    }
    if ref_data == 0 {
        return DefSubclassProc(hwnd, message, wparam, lparam);
    }
    // Cell-based interior mutability keeps shared references sound even if DefSubclassProc
    // or SetWindowPos re-enters drag_callback synchronously.
    let state = &*(ref_data as *const DragThrottleState);
    match message {
        WM_ENTERSIZEMOVE => {
            let (monitor, interval, rect) = monitor_pacing_for_window(hwnd);
            if state.begin_sizemove(monitor, interval, rect) {
                let _ = KillTimer(Some(hwnd), DRAG_FLUSH_TIMER);
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        WM_WINDOWPOSCHANGING if state.in_sizemove.get() && lparam.0 != 0 => {
            let wp = &mut *(lparam.0 as *mut WINDOWPOS);
            let now = Instant::now();
            if is_pure_move(wp.flags) && state.should_check_monitor(wp.x, wp.y, now) {
                let next_monitor = MonitorFromPoint(
                    POINT { x: wp.x, y: wp.y },
                    MONITOR_DEFAULTTONEAREST,
                );
                if next_monitor.0 as isize != state.monitor_handle.get() {
                    let (handle, interval, rect) = monitor_pacing(next_monitor);
                    state.set_monitor_pacing(handle, interval, rect);
                }
            }
            // Tao strips WS_OVERLAPPEDWINDOW (including WS_CAPTION) on fullscreen windows;
            // keep WS_CAPTION windows on the fast path and forward fullscreen windows to Tao.
            match state.on_windowposchanging(wp, now, || {
                (GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_CAPTION.0) != 0
            }) {
                ChangingDecision::Forward { timer } => {
                    apply_drag_timer(hwnd, timer);
                    DefSubclassProc(hwnd, message, wparam, lparam)
                }
                ChangingDecision::ReturnZero { timer } => {
                    apply_drag_timer(hwnd, timer);
                    LRESULT(0)
                }
            }
        }
        WM_WINDOWPOSCHANGED if lparam.0 != 0 => {
            let wp = *(lparam.0 as *const WINDOWPOS);
            match state.on_windowposchanged(wp) {
                ChangedDecision::Forward => DefSubclassProc(hwnd, message, wparam, lparam),
                ChangedDecision::ForwardAndMarkStarted => {
                    let result = DefSubclassProc(hwnd, message, wparam, lparam);
                    state.notified_start.set(true);
                    result
                }
                ChangedDecision::ReturnZero => LRESULT(0),
            }
        }
        WM_TIMER if wparam.0 == DRAG_FLUSH_TIMER => {
            let _ = KillTimer(Some(hwnd), DRAG_FLUSH_TIMER);
            if let Some((x, y)) = state.on_flush_timer() {
                state.flushing_pos.set(true);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    x,
                    y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
                state.flushing_pos.set(false);
            }
            LRESULT(0)
        }
        WM_DPICHANGED => {
            let (monitor, interval, rect) = monitor_pacing_for_window(hwnd);
            if state.on_dpi_changed(monitor, interval, rect) {
                let _ = KillTimer(Some(hwnd), DRAG_FLUSH_TIMER);
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        WM_EXITSIZEMOVE => {
            let flush = state.on_exit_sizemove();
            if flush.disarm_timer {
                let _ = KillTimer(Some(hwnd), DRAG_FLUSH_TIMER);
            }
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            if let Some((x, y)) = flush.pending_pos {
                state.saw_settled_pos.set(false);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    x,
                    y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
                if !state.saw_settled_pos.get() {
                    if let Some(wp) = flush.deferred_windowpos {
                        let _ = DefSubclassProc(
                            hwnd,
                            WM_WINDOWPOSCHANGED,
                            WPARAM(0),
                            LPARAM(&wp as *const WINDOWPOS as isize),
                        );
                    }
                }
            } else if let Some(wp) = flush.deferred_windowpos {
                let _ = DefSubclassProc(
                    hwnd,
                    WM_WINDOWPOSCHANGED,
                    WPARAM(0),
                    LPARAM(&wp as *const WINDOWPOS as isize),
                );
            } else if let Some((wp, lp)) = flush.deferred_move {
                let _ = DefSubclassProc(hwnd, WM_MOVE, WPARAM(wp), LPARAM(lp));
            }
            result
        }
        _ => match state.on_message(message, wparam.0, lparam.0) {
            DragAction::Forward => DefSubclassProc(hwnd, message, wparam, lparam),
            DragAction::Return(code) => LRESULT(code),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pure_move_wp(x: i32, y: i32) -> WINDOWPOS {
        WINDOWPOS {
            hwnd: HWND::default(),
            hwndInsertAfter: HWND::default(),
            x,
            y,
            cx: 800,
            cy: 600,
            flags: SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        }
    }

    #[test]
    fn drag_move_interval_tracks_monitor_refresh_rate() {
        assert_eq!(drag_move_interval_for_hz(60), Duration::from_micros(12_000));
        assert_eq!(drag_move_interval_for_hz(120), Duration::from_micros(6_250));
        assert_eq!(drag_move_interval_for_hz(144), Duration::from_micros(5_208));
        assert_eq!(drag_move_interval_for_hz(240), Duration::from_micros(3_125));
        assert_eq!(drag_move_interval_for_hz(500), Duration::from_micros(2_000));
        assert_eq!(drag_move_interval_for_hz(0), Duration::from_micros(6_250));
    }

    #[test]
    fn drag_throttle_paces_subframe_moves_coalesces_tao_and_flushes_exact_drop() {
        let state = DragThrottleState::default();
        let t0 = Instant::now();
        let interval = drag_move_interval_for_hz(120); // 6.25ms
        let monitor = Some(RECT {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
        });

        // Outside modal drag, moves pass through; WM_MOVING is always absorbed.
        assert_eq!(state.on_message(WM_MOVE, 0, 10), DragAction::Forward);
        assert_eq!(state.on_message(WM_MOVING, 0, 20), DragAction::Return(1));
        assert_eq!(
            state.on_windowposchanged(pure_move_wp(10, 10)),
            ChangedDecision::Forward
        );

        // Bare click + release flushes nothing.
        assert!(!state.begin_sizemove(1, interval, monitor));
        let empty = state.on_exit_sizemove();
        assert_eq!(empty.pending_pos, None);
        assert!(empty.deferred_windowpos.is_none());
        assert_eq!(empty.deferred_move, None);
        assert!(!empty.disarm_timer);

        // Start modal drag.
        assert!(!state.begin_sizemove(1, interval, monitor));

        // Monitor recheck stays quiet inside monitor bounds and throttles off-edge drags.
        assert!(!state.should_check_monitor(100, 100, t0));
        assert!(state.should_check_monitor(-50, 100, t0));
        assert!(!state.should_check_monitor(-55, 100, t0 + Duration::from_millis(50)));
        assert!(state.should_check_monitor(-60, 100, t0 + MONITOR_RECHECK_INTERVAL));

        // 1. First move commits immediately and forwards WM_WINDOWPOSCHANGED + WM_MOVE to dismiss popups.
        let mut wp1 = pure_move_wp(100, 100);
        assert_eq!(
            state.on_windowposchanging(&mut wp1, t0, || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Keep
            }
        );
        assert_eq!(wp1.flags & SWP_NOMOVE, SET_WINDOW_POS_FLAGS(0));
        assert_eq!(
            state.on_windowposchanged(wp1),
            ChangedDecision::ForwardAndMarkStarted
        );
        // Synchronous WM_MOVE inside DefWindowProcW(WM_WINDOWPOSCHANGED) still forwards once.
        assert_eq!(state.on_message(WM_MOVE, 0, 100), DragAction::Forward);
        state.notified_start.set(true);

        // 2. High-polling-rate sub-frame moves (+1ms, +2ms) are skipped with SWP_NOMOVE and arm timer once.
        let mut wp2 = pure_move_wp(105, 100);
        assert_eq!(
            state.on_windowposchanging(&mut wp2, t0 + Duration::from_millis(1), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Arm(7)
            }
        );
        assert_ne!(wp2.flags & SWP_NOMOVE, SET_WINDOW_POS_FLAGS(0));

        let mut wp3 = pure_move_wp(110, 100);
        assert_eq!(
            state.on_windowposchanging(&mut wp3, t0 + Duration::from_millis(2), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Keep
            }
        );
        assert_ne!(wp3.flags & SWP_NOMOVE, SET_WINDOW_POS_FLAGS(0));

        // 3. Move after pacing interval (+7ms) commits, disarms timer, and coalesces WM_WINDOWPOSCHANGED.
        let mut wp4 = pure_move_wp(140, 100);
        assert_eq!(
            state.on_windowposchanging(&mut wp4, t0 + Duration::from_millis(7), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Disarm
            }
        );
        assert_eq!(wp4.flags & SWP_NOMOVE, SET_WINDOW_POS_FLAGS(0));
        let wp4_changed = WINDOWPOS {
            flags: SET_WINDOW_POS_FLAGS(wp4.flags.0 | 0x0800), // Windows sets SWP_NOCLIENTSIZE
            ..wp4
        };
        assert_eq!(
            state.on_windowposchanged(wp4_changed),
            ChangedDecision::ReturnZero
        );

        // 4. Duplicate move at the exact same position is dropped with SWP_NOMOVE without arming timer.
        let mut wp_dup = pure_move_wp(140, 100);
        assert_eq!(
            state.on_windowposchanging(&mut wp_dup, t0 + Duration::from_millis(15), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Keep
            }
        );
        assert_ne!(wp_dup.flags & SWP_NOMOVE, SET_WINDOW_POS_FLAGS(0));

        // 5. Sub-frame move followed by mid-drag pause flushes via timer to exact pixel.
        let mut wp5 = pure_move_wp(155, 110);
        assert_eq!(
            state.on_windowposchanging(&mut wp5, t0 + Duration::from_millis(9), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Arm(7)
            }
        );
        assert_eq!(state.on_flush_timer(), Some((155, 110)));
        state.flushing_pos.set(true);
        let mut wp5_flush = pure_move_wp(155, 110);
        assert_eq!(
            state.on_windowposchanging(&mut wp5_flush, t0 + Duration::from_millis(12), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Keep
            }
        );
        assert_eq!(wp5_flush.flags & SWP_NOMOVE, SET_WINDOW_POS_FLAGS(0));
        state.flushing_pos.set(false);
        assert_eq!(
            state.on_windowposchanged(wp5_flush),
            ChangedDecision::ReturnZero
        );

        // 6. Sub-frame move right before release is flushed via SetWindowPos on WM_EXITSIZEMOVE.
        let mut wp6 = pure_move_wp(162, 115);
        assert_eq!(
            state.on_windowposchanging(&mut wp6, t0 + Duration::from_millis(13), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Arm(7)
            }
        );
        let exit = state.on_exit_sizemove();
        assert_eq!(exit.pending_pos, Some((162, 115)));
        assert!(exit.deferred_windowpos.is_some());
        assert!(exit.disarm_timer);
    }

    #[test]
    fn drag_throttle_forwards_resizes_fullscreen_dpi_and_replays_deferred_windowpos() {
        let state = DragThrottleState::default();
        let t0 = Instant::now();
        let interval = drag_move_interval_for_hz(120);

        assert!(!state.begin_sizemove(1, interval, None));

        // Fullscreen/captionless windows (can_bypass_tao = false) still forward WM_WINDOWPOSCHANGING.
        let mut wp1 = pure_move_wp(50, 50);
        assert_eq!(
            state.on_windowposchanging(&mut wp1, t0, || false),
            ChangingDecision::Forward {
                timer: TimerDirective::Keep
            }
        );
        assert_eq!(
            state.on_windowposchanged(wp1),
            ChangedDecision::ForwardAndMarkStarted
        );
        state.notified_start.set(true);

        // Live resize (SWP_NOSIZE cleared) always forwards and clears pending state.
        let mut resize = WINDOWPOS {
            flags: SWP_NOZORDER | SWP_NOACTIVATE,
            ..pure_move_wp(50, 50)
        };
        assert_eq!(
            state.on_windowposchanging(&mut resize, t0 + Duration::from_millis(1), || true),
            ChangingDecision::Forward {
                timer: TimerDirective::Keep
            }
        );
        assert_eq!(state.on_windowposchanged(resize), ChangedDecision::Forward);

        // DPI change mid-drag resets notified_start so the next move syncs WebView2 immediately.
        assert!(!state.on_dpi_changed(2, drag_move_interval_for_hz(60), None));
        let mut wp2 = pure_move_wp(200, 200);
        assert_eq!(
            state.on_windowposchanging(&mut wp2, t0 + Duration::from_millis(2), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Keep
            }
        );
        assert_eq!(
            state.on_windowposchanged(wp2),
            ChangedDecision::ForwardAndMarkStarted
        );
        state.notified_start.set(true);

        // Another committed move (no pending_pos) replays deferred_windowpos on WM_EXITSIZEMOVE.
        let mut wp3 = pure_move_wp(240, 220);
        assert_eq!(
            state.on_windowposchanging(&mut wp3, t0 + Duration::from_millis(20), || true),
            ChangingDecision::ReturnZero {
                timer: TimerDirective::Keep
            }
        );
        let wp3_changed = WINDOWPOS {
            flags: SET_WINDOW_POS_FLAGS(wp3.flags.0 | 0x0800),
            ..wp3
        };
        assert_eq!(
            state.on_windowposchanged(wp3_changed),
            ChangedDecision::ReturnZero
        );
        let exit = state.on_exit_sizemove();
        assert_eq!(exit.pending_pos, None);
        let replayed = exit.deferred_windowpos.expect("deferred WINDOWPOS");
        assert_eq!((replayed.x, replayed.y), (240, 220));
        assert_eq!(replayed.flags.0 & 0x0800, 0x0800);
        assert!(!exit.disarm_timer);
    }

    #[test]
    fn drag_subclass_end_to_end_lands_on_exact_drop_without_spurious_size() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;

        struct Counters {
            moving: AtomicUsize,
            wpc_changing: AtomicUsize,
            wpc_changed: AtomicUsize,
            moves: AtomicUsize,
            sizes: AtomicUsize,
        }

        unsafe extern "system" fn base_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Counters;
            if !ptr.is_null() {
                let c = &*ptr;
                match msg {
                    WM_MOVING => {
                        c.moving.fetch_add(1, Ordering::Relaxed);
                    }
                    WM_WINDOWPOSCHANGING => {
                        c.wpc_changing.fetch_add(1, Ordering::Relaxed);
                    }
                    WM_WINDOWPOSCHANGED => {
                        c.wpc_changed.fetch_add(1, Ordering::Relaxed);
                    }
                    WM_MOVE => {
                        c.moves.fetch_add(1, Ordering::Relaxed);
                    }
                    WM_SIZE => {
                        c.sizes.fetch_add(1, Ordering::Relaxed);
                    }
                    _ => {}
                }
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }

        unsafe {
            let hinstance = GetModuleHandleW(None).unwrap_or_default();
            let class_name: Vec<u16> = "GsmDragSubclassTest\0".encode_utf16().collect();
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(base_proc),
                hInstance: hinstance.into(),
                lpszClassName: PCWSTR(class_name.as_ptr()),
                ..Default::default()
            };
            let _ = RegisterClassExW(&wc);

            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(class_name.as_ptr()),
                PCWSTR::null(),
                WS_OVERLAPPEDWINDOW,
                -4000,
                -4000,
                400,
                300,
                None,
                None,
                Some(hinstance.into()),
                None,
            )
            .expect("create offscreen test window");

            let state = Box::into_raw(Box::new(DragThrottleState::default())) as usize;
            assert!(SetWindowSubclass(hwnd, Some(drag_callback), DRAG_SUBCLASS, state).as_bool());

            let counters = Counters {
                moving: AtomicUsize::new(0),
                wpc_changing: AtomicUsize::new(0),
                wpc_changed: AtomicUsize::new(0),
                moves: AtomicUsize::new(0),
                sizes: AtomicUsize::new(0),
            };
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, &counters as *const Counters as isize);

            // Simulate modal drag with 80 rapid back-to-back moves (~sub-millisecond spacing).
            let _ = SendMessageW(hwnd, WM_ENTERSIZEMOVE, Some(WPARAM(0)), Some(LPARAM(0)));
            let mut rc = RECT {
                left: -4000,
                top: -4000,
                right: -3600,
                bottom: -3700,
            };
            for i in 1..=80 {
                let x = -4000 + i * 3;
                let y = -4000 + i * 2;
                rc.left = x;
                rc.top = y;
                rc.right = x + 400;
                rc.bottom = y + 300;
                let res = SendMessageW(
                    hwnd,
                    WM_MOVING,
                    Some(WPARAM(0)),
                    Some(LPARAM(&mut rc as *mut RECT as isize)),
                );
                assert_eq!(res, LRESULT(1));
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    x,
                    y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }

            // During the drag, base_proc should never see WM_MOVING, WM_WINDOWPOSCHANGING, or WM_SIZE,
            // and should see only the single initial WM_WINDOWPOSCHANGED + WM_MOVE.
            assert_eq!(counters.moving.load(Ordering::Relaxed), 0);
            assert_eq!(counters.wpc_changing.load(Ordering::Relaxed), 0);
            assert_eq!(counters.wpc_changed.load(Ordering::Relaxed), 1);
            assert_eq!(counters.moves.load(Ordering::Relaxed), 1);
            assert_eq!(counters.sizes.load(Ordering::Relaxed), 0);

            // Exit modal drag: window must settle on the exact final pixel and emit one final move.
            let _ = SendMessageW(hwnd, WM_EXITSIZEMOVE, Some(WPARAM(0)), Some(LPARAM(0)));

            let mut final_rect = RECT::default();
            GetWindowRect(hwnd, &mut final_rect).expect("GetWindowRect");
            assert_eq!((final_rect.left, final_rect.top), (-4000 + 80 * 3, -4000 + 80 * 2));
            assert_eq!(counters.wpc_changed.load(Ordering::Relaxed), 2);
            assert_eq!(counters.moves.load(Ordering::Relaxed), 2);
            assert_eq!(counters.sizes.load(Ordering::Relaxed), 0);

            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            let _ = DestroyWindow(hwnd);
        }
    }

    #[test]
    #[ignore = "steals desktop foreground focus; run with -- --ignored when changing windows_input::focus"]
    fn focus_restores_minimized_window_and_preserves_topmost_style() {
        use windows::core::w;
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;

        unsafe extern "system" fn wnd_proc(
            hwnd: HWND,
            msg: u32,
            wparam: WPARAM,
            lparam: LPARAM,
        ) -> LRESULT {
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }

        unsafe {
            let hinstance = GetModuleHandleW(None).expect("GetModuleHandleW");
            let class_name = w!("GsmFocusBehaviorTestWindow");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wnd_proc),
                hInstance: hinstance.into(),
                lpszClassName: class_name,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);

            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                class_name,
                w!("focus-test"),
                WS_OVERLAPPEDWINDOW,
                -4000,
                -4000,
                320,
                200,
                None,
                None,
                Some(hinstance.into()),
                None,
            )
            .expect("CreateWindowExW");

            let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            assert!(IsIconic(hwnd).as_bool());

            focus(hwnd);

            assert!(!IsIconic(hwnd).as_bool());
            assert_eq!(
                GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST.0 as isize,
                0
            );
            let _ = DestroyWindow(hwnd);
        }
    }
}
