//! Physical desktop coordinates for the OBS capture window and the overlay.
use crate::overlay_magpie::{magpie_info_to_renderer_json, read_native_magpie_info};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
    Graphics::Gdi::{
        ClientToScreen, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    },
    UI::{
        Shell::{SHQueryUserNotificationState, QUNS_RUNNING_D3D_FULL_SCREEN},
        WindowsAndMessaging::*,
    },
};

#[derive(Default)]
pub(super) struct Displays {
    measured: Option<Instant>,
    bounds: Vec<[i32; 4]>,
}
impl Displays {
    pub(super) fn bounds(&mut self) -> &[[i32; 4]] {
        use windows::Win32::{
            Foundation::LPARAM,
            Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR},
        };
        unsafe extern "system" fn collect(
            _: HMONITOR,
            _: HDC,
            rect: *mut RECT,
            ctx: LPARAM,
        ) -> windows::core::BOOL {
            // EnumDisplayMonitors calls synchronously for the duration of this borrow.
            let bounds = unsafe { &mut *(ctx.0 as *mut Vec<[i32; 4]>) };
            let r = unsafe { *rect };
            bounds.push([r.left, r.top, r.right - r.left, r.bottom - r.top]);
            true.into()
        }
        if self
            .measured
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            let mut next: Vec<[i32; 4]> = Vec::new();
            if unsafe {
                EnumDisplayMonitors(
                    None,
                    None,
                    Some(collect),
                    LPARAM((&mut next as *mut Vec<[i32; 4]>) as isize),
                )
            }
            .as_bool()
                && !next.is_empty()
            {
                self.bounds = next;
            }
            self.measured = Some(Instant::now());
        }
        &self.bounds
    }
}

fn window_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    unsafe {
        GetWindowRect(hwnd, &mut rect).ok()?;
    }
    Some(rect)
}
fn client_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    let mut origin = POINT::default();
    unsafe {
        GetClientRect(hwnd, &mut rect).ok()?;
        ClientToScreen(hwnd, &mut origin).ok().ok()?;
    }
    Some(RECT {
        left: origin.x,
        top: origin.y,
        right: origin.x + rect.right,
        bottom: origin.y + rect.bottom,
    })
}
fn rect_json(r: RECT) -> Value {
    json!({"left":r.left,"top":r.top,"right":r.right,"bottom":r.bottom,"width":r.right-r.left,"height":r.bottom-r.top})
}
fn monitor_rect(hwnd: HWND) -> Option<RECT> {
    let mut monitor = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        if !GetMonitorInfoW(
            MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
            &mut monitor,
        )
        .as_bool()
        {
            return None;
        }
    }
    Some(monitor.rcMonitor)
}
fn fullscreen(r: RECT, m: RECT) -> bool {
    r.left.abs_diff(m.left) <= 2
        && r.top.abs_diff(m.top) <= 2
        && (r.right - r.left).abs_diff(m.right - m.left) <= 2
        && (r.bottom - r.top).abs_diff(m.bottom - m.top) <= 2
}
fn is_overlay_process(class: &str, image: &std::path::Path) -> bool {
    let Some(exe) = image.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    // The lock-key indicator can keep a visible window even at zero opacity.
    exe.eq_ignore_ascii_case("OSD.exe")
        || (class.contains("Chrome")
            && matches!(
                exe.to_ascii_lowercase().as_str(),
                "gsm_overlay.exe"
                    | "obs64.exe"
                    | "obs32.exe"
                    | "streamlabs obs.exe"
                    | "xsplit.broadcaster.exe"
                    | "gamebar.exe"
                    | "nvidia share.exe"
                    | "nvcontainer.exe"
                    | "lunatranslator.exe"
                    | "jl.exesharex.exe"
            ))
}

#[derive(Default)]
pub(super) struct CoverageExclusions {
    executables: Vec<String>,
    classes: Vec<String>,
    overlay_settings: bool,
}

const OVERLAY_SETTINGS_RULE: &str = "window:GSM Overlay Settings";

impl CoverageExclusions {
    pub(super) fn parse(value: &str) -> Self {
        let mut rules = Self::default();
        for line in value.lines().map(str::trim).filter(|s| !s.is_empty()) {
            if line.eq_ignore_ascii_case(OVERLAY_SETTINGS_RULE) {
                rules.overlay_settings = true;
            } else if let Some((prefix, class)) = line.split_once(':') {
                if prefix.eq_ignore_ascii_case("class") && !class.trim().is_empty() {
                    rules.classes.push(class.trim().to_owned());
                }
            } else {
                rules.executables.push(line.to_owned());
            }
        }
        rules
    }

    fn ignores_class(&self, class: &str) -> bool {
        class == crate::overlay_host::OVERLAY_TEXTHOOKER_LABEL
            || class == crate::overlay_host::OVERLAY_CUSTOM_PAGE_LABEL
            || self.classes.iter().any(|name| class.eq_ignore_ascii_case(name))
    }

    fn ignores_image(&self, image: &std::path::Path) -> bool {
        image
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|exe| {
                self.executables
                    .iter()
                    .any(|name| exe.eq_ignore_ascii_case(name))
            })
    }
}

pub(super) fn invisible_surface(hwnd: HWND, style: u32) -> bool {
    let mut cloaked = 0u32;
    unsafe {
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
        {
            return true;
        }
        let mut alpha = 255;
        let mut flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS::default();
        style & WS_EX_LAYERED.0 != 0
            && GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)).is_ok()
            && flags.contains(LWA_ALPHA)
            && alpha == 0
    }
}

struct CoveringWindow {
    pid: u32,
    window_class: String,
    executable: Option<String>,
    coverage_rule: Option<&'static str>,
}

fn is_ignored_window_class(class: &str) -> bool {
    // Taskbar hover thumbnail flyouts and native Win32 tooltips should never count as covering app windows.
    class.eq_ignore_ascii_case("TaskListThumbnailWnd")
        || class.eq_ignore_ascii_case("tooltips_class32")
        || class.starts_with("Window_Magpie_")
        || class.starts_with("Magpie_")
        || (class.contains("Qt5") && class.contains("QWindowIcon"))
        || class.contains("CEF-OSC-WIDGET")
        || (class.contains("HwndWrapper") && class.contains("[JL;"))
}

fn is_webview_popup_window(class: &str, title: &str, image: &std::path::Path) -> bool {
    title.is_empty()
        && class.contains("Chrome")
        && image
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|exe| exe.eq_ignore_ascii_case("msedgewebview2.exe"))
}

fn cached_image_path(pid: u32) -> Option<std::path::PathBuf> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    const CACHE_TTL: Duration = Duration::from_secs(5);
    const MAX_ENTRIES: usize = 256;
    static CACHE: OnceLock<Mutex<HashMap<u32, (Instant, Option<std::path::PathBuf>)>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let now = Instant::now();
    {
        let guard = cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((checked, path)) = guard.get(&pid) {
            if now.saturating_duration_since(*checked) < CACHE_TTL {
                return path.clone();
            }
        }
    }
    let resolved = super::process::image_path(pid);
    let mut guard = cache.lock().unwrap_or_else(|p| p.into_inner());
    if guard.len() >= MAX_ENTRIES {
        guard.retain(|_, (checked, _)| now.saturating_duration_since(*checked) < CACHE_TTL);
        if guard.len() >= MAX_ENTRIES {
            guard.clear();
        }
    }
    guard.insert(pid, (now, resolved.clone()));
    resolved
}

fn covering_window(hwnd: HWND, exclusions: &CoverageExclusions) -> Option<CoveringWindow> {
    let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    let passthrough = WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0;
    if style & passthrough == passthrough || invisible_surface(hwnd, style) {
        return None;
    }
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    let class = String::from_utf16_lossy(&buf[..n as usize]);
    if exclusions.ignores_class(&class) || is_ignored_window_class(&class) {
        return None;
    }
    let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
    let title = String::from_utf16_lossy(&buf[..n as usize]).to_ascii_lowercase();
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    let settings = pid == std::process::id()
        && matches!(title.as_str(), "gsm overlay settings" | "overlay settings");
    if settings && exclusions.overlay_settings {
        return None;
    }
    if pid == std::process::id() && title == "vn guide" {
        return None;
    }
    if !settings
        && ([
            "gsm overlay",
            "gsm_overlay",
            "nvidia geforce overlay",
            "rtss",
            "rivatuner",
            "sharex - screen recording",
        ]
        .iter()
        .any(|s| title.contains(s))
            || (class.contains("Chrome") && title.contains("gsm") && title.contains("overlay")))
    {
        return None;
    }
    let image = cached_image_path(pid);
    if image.as_ref().is_some_and(|p| {
        exclusions.ignores_image(p)
            || (!settings
                && (is_overlay_process(&class, p) || is_webview_popup_window(&class, &title, p)))
    }) {
        return None;
    }
    let executable = image
        .as_deref()
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().into_owned());
    Some(CoveringWindow {
        pid,
        window_class: class,
        executable,
        coverage_rule: settings.then_some(OVERLAY_SETTINGS_RULE),
    })
}

fn coverage(
    hwnd: HWND,
    source: HWND,
    bounds: RECT,
    exclusions: &CoverageExclusions,
) -> (Vec<Value>, bool) {
    let mut rects = Vec::new();
    let mut current = hwnd;
    // A desktop can reorder while traversing. Bound the walk even if it cycles.
    for _ in 0..512 {
        let Ok(next) = (unsafe { GetWindow(current, GW_HWNDPREV) }) else {
            break;
        };
        if next == current || next == hwnd {
            break;
        }
        current = next;
        if next == source || unsafe { !IsWindowVisible(next).as_bool() || IsIconic(next).as_bool() }
        {
            continue;
        }
        let Some(r) = window_rect(next) else { continue };
        if r.left >= r.right
            || r.top >= r.bottom
            || r.left >= bounds.right
            || r.top >= bounds.bottom
            || r.right <= bounds.left
            || r.bottom <= bounds.top
        {
            continue;
        }
        let Some(owner) = covering_window(next, exclusions) else {
            continue;
        };
        let mut rect = rect_json(r);
        rect["hwnd"] = json!(next.0 as usize);
        rect["pid"] = json!(owner.pid);
        rect["window_class"] = json!(owner.window_class);
        if let Some(exe) = owner.executable {
            rect["executable"] = json!(exe);
        }
        if let Some(rule) = owner.coverage_rule {
            rect["coverage_rule"] = json!(rule);
        }
        rects.push(rect);
        if r.left <= bounds.left + 10
            && r.right >= bounds.right - 10
            && r.top <= bounds.top + 15
            && r.bottom >= bounds.bottom - 80
        {
            return (rects, true);
        }
    }
    (rects, false)
}

// Magpie can be separated from its focused source by a nonactivating window.
// Respect owned dialogs and intentional topmost windows. Revalidate the source
// immediately before changing its position in the desktop stack.
fn repair_magpie(source: HWND, scaling: HWND, bounds: RECT, last: &mut Vec<usize>) {
    // User coverage preferences do not change which windows Magpie can reorder.
    let exclusions = CoverageExclusions::default();
    let mut blockers = vec![source.0 as usize, scaling.0 as usize];
    let mut current = source;
    for _ in 0..256 {
        let Ok(next) = (unsafe { GetWindow(current, GW_HWNDPREV) }) else {
            break;
        };
        if next == scaling {
            if blockers.len() > 2
                && blockers != *last
                && unsafe { GetForegroundWindow() } == source
                && window_rect(source) == Some(bounds)
                && read_native_magpie_info().is_some_and(|m| {
                    m.hwnd == scaling.0 as usize as u64 && m.source_hwnd == source.0 as usize as u64
                })
            {
                unsafe {
                    let _ = SetWindowPos(
                        source,
                        Some(HWND_TOP),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOACTIVATE
                            | SWP_NOOWNERZORDER
                            | SWP_ASYNCWINDOWPOS,
                    );
                }
            }
            *last = blockers;
            return;
        }
        if next == source || next == current {
            break;
        }
        current = next;
        if unsafe { !IsWindowVisible(next).as_bool() || IsIconic(next).as_bool() } {
            continue;
        }
        let Some(r) = window_rect(next) else { continue };
        if r.left >= bounds.right
            || r.top >= bounds.bottom
            || r.right <= bounds.left
            || r.bottom <= bounds.top
            || covering_window(next, &exclusions).is_none()
        {
            continue;
        }
        if unsafe { GetWindowLongW(next, GWL_EXSTYLE) } as u32 & WS_EX_TOPMOST.0 != 0
            || unsafe { GetWindow(next, GW_OWNER) }.ok() == Some(source)
        {
            break;
        }
        blockers.push(next.0 as usize);
    }
    last.clear();
}
fn sustained(start: &mut Option<Instant>, active: bool, seconds: u64) -> bool {
    if active {
        start.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(seconds)
    } else {
        *start = None;
        false
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct MoveSizeHint {
    pub in_modal: bool,
    pub moved: bool,
    pub settling: bool,
    pub force_settle: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EventAction {
    Ignore,
    Immediate,
    SettleTarget,
    Dirty,
}

#[derive(Default)]
pub(super) struct MoveSizeTracker {
    tracked_hwnd: AtomicUsize,
    presentation_hwnd: AtomicUsize,
    movesize_hwnd: AtomicUsize,
    movesize_moved: AtomicBool,
    movesize_settled: AtomicBool,
    target_settling: AtomicBool,
}

impl MoveSizeTracker {
    pub(super) fn set_tracked(&self, hwnd: usize) -> bool {
        let prev = self.tracked_hwnd.swap(hwnd, Ordering::AcqRel);
        if prev != hwnd {
            self.presentation_hwnd.store(0, Ordering::Release);
            self.movesize_hwnd.store(0, Ordering::Release);
            self.movesize_moved.store(false, Ordering::Release);
            self.movesize_settled.store(false, Ordering::Release);
            self.target_settling.store(false, Ordering::Release);
        }
        (prev == 0) != (hwnd == 0)
    }

    pub(super) fn has_tracked(&self) -> bool {
        self.tracked_hwnd.load(Ordering::Acquire) != 0
            || self.presentation_hwnd.load(Ordering::Acquire) != 0
    }

    pub(super) fn set_presentation(&self, hwnd: usize) {
        let prev = self.presentation_hwnd.swap(hwnd, Ordering::AcqRel);
        if prev != hwnd && prev != 0 {
            let _ = self.movesize_hwnd.compare_exchange(
                prev,
                0,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
            self.movesize_moved.store(false, Ordering::Release);
            self.movesize_settled.store(false, Ordering::Release);
            self.target_settling.store(false, Ordering::Release);
        }
    }

    pub(super) fn is_tracked(&self, hwnd: usize) -> bool {
        hwnd != 0
            && (hwnd == self.tracked_hwnd.load(Ordering::Acquire)
                || hwnd == self.presentation_hwnd.load(Ordering::Acquire))
    }

    pub(super) fn is_moving_or_settling(&self) -> bool {
        let ms = self.movesize_hwnd.load(Ordering::Acquire);
        (self.is_tracked(ms) && self.movesize_moved.load(Ordering::Acquire))
            || self.target_settling.load(Ordering::Acquire)
    }

    pub(super) fn set_settling(&self, settling: bool) {
        self.target_settling.store(settling, Ordering::Release);
    }

    pub(super) fn on_event(
        &self,
        event: u32,
        hwnd: usize,
        is_target_child: impl FnOnce(usize) -> bool,
    ) -> EventAction {
        match event {
            EVENT_SYSTEM_MOVESIZESTART => {
                self.movesize_hwnd.store(hwnd, Ordering::Release);
                self.movesize_moved.store(false, Ordering::Release);
                self.movesize_settled.store(false, Ordering::Release);
                // Do not wake on bare titlebar clicks; wait for actual motion or MOVESIZEEND.
                EventAction::Ignore
            }
            EVENT_SYSTEM_MOVESIZEEND => {
                let prev = self.movesize_hwnd.swap(0, Ordering::AcqRel);
                self.movesize_moved.store(false, Ordering::Release);
                if self.is_tracked(hwnd) || self.is_tracked(prev) {
                    self.movesize_settled.store(true, Ordering::Release);
                    self.target_settling.store(false, Ordering::Release);
                    EventAction::Immediate
                } else {
                    EventAction::Dirty
                }
            }
            EVENT_OBJECT_LOCATIONCHANGE => {
                if self.is_tracked(hwnd) {
                    if self.movesize_hwnd.load(Ordering::Acquire) == hwnd {
                        if !self.movesize_moved.swap(true, Ordering::AcqRel) {
                            EventAction::Immediate
                        } else {
                            EventAction::Ignore
                        }
                    } else {
                        self.target_settling.store(true, Ordering::Release);
                        EventAction::SettleTarget
                    }
                } else {
                    let ms = self.movesize_hwnd.load(Ordering::Acquire);
                    if self.is_tracked(ms) && is_target_child(ms) {
                        EventAction::Ignore
                    } else {
                        EventAction::Dirty
                    }
                }
            }
            EVENT_SYSTEM_FOREGROUND => {
                let prev = self.movesize_hwnd.load(Ordering::Acquire);
                if prev != 0 && prev != hwnd {
                    self.clear_if_stale(prev, 0);
                }
                EventAction::Immediate
            }
            EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND => {
                if event == EVENT_SYSTEM_MINIMIZESTART {
                    self.clear_if_stale(hwnd, 0);
                }
                EventAction::Immediate
            }
            EVENT_OBJECT_DESTROY => {
                let was_moving = self
                    .movesize_hwnd
                    .compare_exchange(hwnd, 0, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok();
                if was_moving {
                    self.movesize_moved.store(false, Ordering::Release);
                    if self.is_tracked(hwnd) {
                        self.target_settling.store(false, Ordering::Release);
                        return EventAction::Immediate;
                    }
                }
                EventAction::Dirty
            }
            _ => EventAction::Dirty,
        }
    }

    pub(super) fn take_hint(&self, hwnd: usize, presentation_hwnd: usize) -> MoveSizeHint {
        let matches_pair = |h: usize| h != 0 && (h == hwnd || h == presentation_hwnd);
        let tracked = self.is_tracked(hwnd)
            || (presentation_hwnd != 0 && self.is_tracked(presentation_hwnd));
        let force_settle = tracked && self.movesize_settled.swap(false, Ordering::AcqRel);
        let ms = self.movesize_hwnd.load(Ordering::Acquire);
        let in_modal = matches_pair(ms);
        let moved = in_modal && self.movesize_moved.load(Ordering::Acquire);
        let settling = tracked && self.target_settling.load(Ordering::Acquire);
        MoveSizeHint {
            in_modal,
            moved,
            settling,
            force_settle,
        }
    }

    pub(super) fn clear_if_stale(&self, hwnd: usize, presentation_hwnd: usize) {
        for candidate in [hwnd, presentation_hwnd] {
            if candidate != 0
                && self
                    .movesize_hwnd
                    .compare_exchange(candidate, 0, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
            {
                self.movesize_moved.store(false, Ordering::Release);
            }
        }
    }
}

fn thread_in_movesize(thread_id: u32) -> Option<bool> {
    if thread_id == 0 {
        return None;
    }
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(thread_id, &mut info).ok()? };
    Some(info.flags.contains(GUI_INMOVESIZE))
}

fn thread_in_movesize_any(primary: HWND, secondary: Option<HWND>) -> Option<bool> {
    let mut saw_false = false;
    for hwnd in std::iter::once(primary).chain(secondary) {
        let mut pid = 0;
        let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        match thread_in_movesize(tid) {
            Some(true) => return Some(true),
            Some(false) => saw_false = true,
            None => {}
        }
    }
    saw_false.then_some(false)
}

fn edge_to_rect(r: crate::overlay_magpie::EdgeRect) -> RECT {
    RECT {
        left: r.left.round() as i32,
        top: r.top.round() as i32,
        right: r.right.round() as i32,
        bottom: r.bottom.round() as i32,
    }
}

fn resolve_movesize_state(
    hint: MoveSizeHint,
    gui_in_movesize: Option<bool>,
    settled_rect: Option<RECT>,
    live_rect: Option<RECT>,
) -> (bool, bool, bool) {
    // Returns (hold_geometry, window_moving, stale_hook).
    if hint.force_settle {
        return (false, false, false);
    }
    let stale_hook = hint.in_modal && gui_in_movesize == Some(false);
    let in_modal = if hint.in_modal {
        !stale_hook
    } else {
        gui_in_movesize == Some(true)
    };
    let rect_changed = settled_rect
        .zip(live_rect)
        .is_some_and(|(prev, curr)| prev != curr);
    if in_modal {
        let moving = hint.moved || rect_changed;
        return (settled_rect.is_some(), moving, false);
    }
    if hint.settling && settled_rect.is_some() {
        return (true, rect_changed, stale_hook);
    }
    (false, false, stale_hook)
}

#[derive(Clone)]
struct SettledGeometry {
    window_rect: RECT,
    client_rect: Option<RECT>,
    monitor: Option<RECT>,
    screen: Option<RECT>,
    magpie: Option<crate::overlay_magpie::MagpieInfo>,
    presentation_rect: Option<RECT>,
}

#[derive(Default)]
pub(super) struct Sampler {
    identity: Option<(u64, u32)>,
    hidden: Option<Instant>,
    exclusive: Option<Instant>,
    last_repair: Vec<usize>,
    settled: Option<SettledGeometry>,
}

#[derive(Default)]
pub(super) struct WindowTracker {
    sampler: Sampler,
    displays: Displays,
}

impl WindowTracker {
    pub(super) fn update(
        &mut self,
        state: &mut Value,
        native: bool,
        exclusions: &CoverageExclusions,
        movesize: &MoveSizeTracker,
    ) {
        let target = state["target_id"].as_u64().zip(
            state["target_pid"].as_u64().and_then(|p| u32::try_from(p).ok()),
        );
        if target.is_none() && native {
            return;
        }
        let bounds = self.displays.bounds();
        state["displays"] = json!(bounds);
        let Some((hwnd, pid)) = target else { return };
        let live_magpie = read_native_magpie_info().filter(|m| m.source_hwnd == hwnd);
        let pres_hwnd = live_magpie.as_ref().map_or(0, |m| m.hwnd as usize);
        movesize.set_presentation(pres_hwnd);
        let hint = movesize.take_hint(hwnd as usize, pres_hwnd);
        let (frame, stale_hook) = self.sampler.sample_with_hint(
            hwnd,
            pid,
            super::text(&state["window_info"], "title"),
            bounds,
            exclusions,
            hint,
            live_magpie,
        );
        if stale_hook {
            movesize.clear_if_stale(hwnd as usize, pres_hwnd);
        }
        let status = super::text(&frame, "data");
        state["window_inactive"] = json!(matches!(status, "minimized" | "obscured" | "background"));
        if native && status == "closed" {
            state["active"] = json!(false);
        }
        state["available"] = json!(state["active"] == true && !matches!(status, "minimized" | "closed"));
        state["window_state"] = frame;
    }
}

impl Sampler {
    #[cfg(test)]
    fn sample(
        &mut self,
        id: u64,
        expected_pid: u32,
        title: &str,
        displays: &[[i32; 4]],
        exclusions: &CoverageExclusions,
    ) -> Value {
        self.sample_with_hint(
            id,
            expected_pid,
            title,
            displays,
            exclusions,
            MoveSizeHint::default(),
            None,
        )
        .0
    }

    fn sample_with_hint(
        &mut self,
        id: u64,
        expected_pid: u32,
        title: &str,
        displays: &[[i32; 4]],
        exclusions: &CoverageExclusions,
        hint: MoveSizeHint,
        live_magpie: Option<crate::overlay_magpie::MagpieInfo>,
    ) -> (Value, bool) {
        let identity = Some((id, expected_pid));
        if self.identity != identity {
            *self = Self {
                identity,
                ..Default::default()
            };
        }
        let hwnd = HWND(id as usize as *mut _);
        let mut pid = 0;
        let _ = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        let mut state = if pid != expected_pid {
            "closed"
        } else if unsafe { IsIconic(hwnd).as_bool() } {
            "minimized"
        } else if !unsafe { IsWindowVisible(hwnd).as_bool() } {
            "closed"
        } else if unsafe { GetForegroundWindow() } == hwnd {
            "active"
        } else {
            "background"
        };
        let visible = matches!(state, "active" | "background");
        let live_rect = visible.then(|| window_rect(hwnd)).flatten();
        let live_magpie = live_rect.and(live_magpie).filter(|m| m.source_hwnd == id);
        let live_magpie_hwnd = live_magpie.as_ref().map(|m| HWND(m.hwnd as usize as *mut _));
        let live_pres_rect = live_magpie.as_ref().map(|m| {
            window_rect(HWND(m.hwnd as usize as *mut _))
                .unwrap_or_else(|| edge_to_rect(m.window_bounds))
        });
        let magpie_same_window = self
            .settled
            .as_ref()
            .and_then(|s| s.magpie.as_ref().map(|m| m.hwnd))
            == live_magpie.as_ref().map(|m| m.hwnd);
        let settled_dest = self
            .settled
            .as_ref()
            .and_then(|s| s.magpie.as_ref().map(|m| edge_to_rect(m.window_bounds)));
        let live_dest = live_magpie.as_ref().map(|m| edge_to_rect(m.window_bounds));
        let (settled_compare, live_compare) = if live_magpie.is_some() {
            let dest_changed = settled_dest.zip(live_dest).is_some_and(|(a, b)| a != b);
            let source_changed = self
                .settled
                .as_ref()
                .map(|s| s.window_rect)
                .zip(live_rect)
                .is_some_and(|(a, b)| a != b);
            if dest_changed {
                (settled_dest, live_dest)
            } else if source_changed {
                (self.settled.as_ref().map(|s| s.window_rect), live_rect)
            } else {
                (
                    self.settled
                        .as_ref()
                        .and_then(|s| s.presentation_rect)
                        .or_else(|| self.settled.as_ref().map(|s| s.window_rect)),
                    live_pres_rect.or(live_rect),
                )
            }
        } else {
            (self.settled.as_ref().map(|s| s.window_rect), live_rect)
        };
        let (hold_geometry, window_moving, stale_hook) = if visible && magpie_same_window {
            let gui = if hint.force_settle {
                None
            } else {
                thread_in_movesize_any(hwnd, live_magpie_hwnd)
            };
            resolve_movesize_state(hint, gui, settled_compare, live_compare)
        } else if !visible {
            self.settled = None;
            (false, false, hint.in_modal)
        } else {
            // Magpie started, stopped, or switched presentation window: commit immediately.
            (false, false, false)
        };
        let (rect, magpie) = if hold_geometry {
            let settled = self.settled.as_ref().unwrap();
            (Some(settled.window_rect), settled.magpie.clone())
        } else {
            (live_rect, live_magpie)
        };
        let presentation = magpie
            .as_ref()
            .map_or(hwnd, |m| HWND(m.hwnd as usize as *mut _));
        if let (Some(r), true) = (rect, state == "active" && magpie.is_some() && !window_moving) {
            repair_magpie(hwnd, presentation, r, &mut self.last_repair);
        } else if !window_moving {
            self.last_repair.clear();
        }
        let bounds = magpie
            .as_ref()
            .map(|m| edge_to_rect(m.window_bounds))
            .or(rect);
        let (occluders, covered) = bounds
            .map(|r| coverage(presentation, hwnd, r, exclusions))
            .unwrap_or_default();
        if covered && state == "background" {
            state = "obscured";
        }
        let (client, monitor, screen) = if hold_geometry {
            let settled = self.settled.as_ref().unwrap();
            (settled.client_rect, settled.monitor, settled.screen)
        } else {
            let client = rect.and_then(|_| client_rect(hwnd));
            let monitor = rect.and_then(|_| monitor_rect(hwnd));
            let screen = if presentation == hwnd {
                monitor
            } else {
                monitor_rect(presentation)
            };
            if let Some(window_rect) = rect {
                self.settled = Some(SettledGeometry {
                    window_rect,
                    client_rect: client,
                    monitor,
                    screen,
                    magpie: magpie.clone(),
                    presentation_rect: live_pres_rect,
                });
            } else {
                self.settled = None;
            }
            (client, monitor, screen)
        };
        let capture_monitor = monitor.and_then(|m| {
            displays
                .iter()
                .position(|d| *d == [m.left, m.top, m.right - m.left, m.bottom - m.top])
        });
        let full = bounds.zip(screen).is_some_and(|(r, m)| fullscreen(r, m));
        let exclusive = state == "active"
            && full
            && magpie.is_none()
            && unsafe { SHQueryUserNotificationState() }
                .is_ok_and(|s| s == QUNS_RUNNING_D3D_FULL_SCREEN);
        let mut cursor = CURSORINFO {
            cbSize: std::mem::size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        let hidden = state == "active"
            && unsafe { GetCursorInfo(&mut cursor) }.is_ok()
            && cursor.flags.0 & CURSOR_SHOWING.0 == 0;
        let hidden = sustained(&mut self.hidden, hidden, 3);
        (
            json!({"type":"window_state","data":state,"target_hwnd":id,"game":title,"is_fullscreen":full,
                "is_exclusive_fullscreen":sustained(&mut self.exclusive,exclusive,2),"cursor_hidden":hidden,"recommend_manual_mode":hidden,
                "window_moving":window_moving,
                "overlay_monitor_bounds":screen.map(|r| json!({"left":r.left,"top":r.top,"width":r.right-r.left,"height":r.bottom-r.top})),
                "capture_monitor":capture_monitor,"target_window_rect":rect.map(rect_json),"target_client_rect":client.map(rect_json),
                "magpie_info":magpie_info_to_renderer_json(magpie.as_ref()),"occlusion_rects":occluders}),
            stale_hook,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::is_overlay_process;
    use std::path::Path;

    #[test]
    fn overlay_monitor_follows_the_window_across_connected_displays() {
        use super::{CoverageExclusions, Displays, Sampler};
        use windows::{core::w, Win32::UI::WindowsAndMessaging::*};

        let mut displays = Displays::default();
        let layout = displays.bounds();
        assert!(!layout.is_empty());
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                w!("STATIC"),
                w!("Monitor tracking fixture"),
                WS_POPUP,
                0,
                0,
                20,
                20,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            SetLayeredWindowAttributes(hwnd, Default::default(), 0, LWA_ALPHA).unwrap();
            let mut sampler = Sampler::default();
            let mut sample = || sampler.sample(hwnd.0 as usize as u64, std::process::id(), "", layout, &CoverageExclusions::default());
            for &[left, top, width, height] in layout {
                SetWindowPos(hwnd, None, left + width / 2, top + height / 2, 20, 20,
                    SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW).unwrap();
                assert_eq!(sample()["overlay_monitor_bounds"], serde_json::json!({
                    "left":left, "top":top, "width":width, "height":height
                }));
            }
            let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            assert!(sample()["overlay_monitor_bounds"].is_null());
            DestroyWindow(hwnd).unwrap();
            assert!(sample()["overlay_monitor_bounds"].is_null());
        }
    }

    #[test]
    fn overlay_settings_covers_text_independently_of_the_lookup_overlay() {
        use windows::{core::w, Win32::UI::WindowsAndMessaging::*};
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("STATIC"),
                w!("GSM Overlay Settings"),
                WS_POPUP,
                0,
                0,
                10,
                10,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let defaults = super::CoverageExclusions::default();
            let owner = super::covering_window(hwnd, &defaults).unwrap();
            assert_eq!(owner.coverage_rule, Some(super::OVERLAY_SETTINGS_RULE));
            let exclusions = super::CoverageExclusions::parse(super::OVERLAY_SETTINGS_RULE);
            assert!(super::covering_window(hwnd, &exclusions).is_none());
            SetWindowTextW(hwnd, w!("GSM Overlay")).unwrap();
            assert!(super::covering_window(hwnd, &defaults).is_none());
            SetWindowTextW(hwnd, w!("VN Guide")).unwrap();
            assert!(super::covering_window(hwnd, &defaults).is_none());
            DestroyWindow(hwnd).unwrap();
        }
    }

    #[test]
    fn only_zero_global_alpha_makes_a_layered_window_invisible() {
        use windows::{core::w, Win32::UI::WindowsAndMessaging::*};
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_NOACTIVATE,
                w!("STATIC"),
                w!(""),
                WS_POPUP,
                0,
                0,
                10,
                10,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            for alpha in [0, 1, 128, 255] {
                SetLayeredWindowAttributes(hwnd, Default::default(), alpha, LWA_ALPHA).unwrap();
                assert_eq!(super::invisible_surface(hwnd, WS_EX_LAYERED.0), alpha == 0);
            }
            DestroyWindow(hwnd).unwrap();
        }
    }

    #[test]
    fn custom_coverage_rules_match_exact_names_and_classes() {
        let rules = super::CoverageExclusions::parse(
            " Vendor OSD.exe \r\n CLASS: IndicatorWindow \n\nclass: ",
        );
        assert!(rules.ignores_image(Path::new(r"C:\Vendor\vendor osd.EXE")));
        assert!(!rules.ignores_image(Path::new("Other Vendor OSD.exe")));
        assert!(rules.ignores_class("indicatorwindow"));
        assert!(!rules.ignores_class("IndicatorWindowDialog"));
        assert!(!rules.ignores_class(""));
        assert!(!rules.ignores_class("Vendor OSD.exe"));
        assert!(!rules.ignores_image(Path::new("IndicatorWindow")));
    }

    #[test]
    fn text_feed_is_always_excluded_from_game_coverage() {
        for rules in ["", "class:IndicatorWindow"] {
            let exclusions = super::CoverageExclusions::parse(rules);
            assert!(exclusions.ignores_class(crate::overlay_host::OVERLAY_TEXTHOOKER_LABEL));
            assert!(exclusions.ignores_class(crate::overlay_host::OVERLAY_CUSTOM_PAGE_LABEL));
            assert!(!exclusions.ignores_class("Chrome_WidgetWin_1"));
        }
    }

    #[test]
    fn taskbar_thumbnail_window_class_is_excluded_without_ignoring_explorer() {
        assert!(super::is_ignored_window_class("TaskListThumbnailWnd"));
        assert!(super::is_ignored_window_class("tasklistthumbnailwnd"));
        assert!(super::is_ignored_window_class("tooltips_class32"));
        assert!(!super::is_ignored_window_class("CabinetWClass"));
        assert!(!is_overlay_process(
            "CabinetWClass",
            Path::new(r"C:\Windows\explorer.exe")
        ));
    }

    #[test]
    fn webview_tooltip_popups_do_not_occlude_overlay_windows() {
        let webview = Path::new(r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application\msedgewebview2.exe");
        assert!(super::is_webview_popup_window("Chrome_WidgetWin_1", "", webview));
        assert!(!super::is_webview_popup_window("Chrome_WidgetWin_1", "Some App", webview));
        assert!(!super::is_webview_popup_window(
            "Chrome_WidgetWin_1",
            "",
            Path::new(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe")
        ));
    }

    #[test]
    fn lock_key_osd_is_ignored_by_exact_executable_name_across_window_classes() {
        let class = "IndicatorWindow";
        assert!(is_overlay_process(class, Path::new(r"C:\Vendor\OSD.exe")));
        assert!(is_overlay_process(class, Path::new("osd.EXE")));
        assert!(!is_overlay_process(class, Path::new("GameOSD.exe")));
        assert!(!is_overlay_process(class, Path::new("obs64.exe")));
        assert!(is_overlay_process(
            "Chrome_WidgetWin_1",
            Path::new("obs64.exe")
        ));
    }

    #[test]
    fn movesize_tracker_suppresses_intermediate_drag_events_and_settles_on_end() {
        use super::{EventAction, MoveSizeHint, MoveSizeTracker};
        use windows::Win32::UI::WindowsAndMessaging::{
            EVENT_OBJECT_DESTROY, EVENT_OBJECT_LOCATIONCHANGE, EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MOVESIZESTART,
        };

        let tracker = MoveSizeTracker::default();
        let target = 0x100usize;
        let other = 0x200usize;
        let child = 0x101usize;
        assert!(!tracker.has_tracked());
        assert!(tracker.set_tracked(target));
        assert!(tracker.has_tracked());
        assert!(!tracker.set_tracked(target));
        assert!(!tracker.set_tracked(other));
        assert!(tracker.set_tracked(0));
        assert!(!tracker.has_tracked());
        assert!(!tracker.set_tracked(0));
        assert!(tracker.set_tracked(target));

        // Bare titlebar click starts a modal loop without waking or hiding.
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZESTART, target, |_| false),
            EventAction::Ignore
        );
        assert_eq!(
            tracker.take_hint(target, 0),
            MoveSizeHint {
                in_modal: true,
                moved: false,
                settling: false,
                force_settle: false,
            }
        );

        // First real drag delta wakes once so UI hides; subsequent deltas and child moves are ignored.
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, target, |_| false),
            EventAction::Immediate
        );
        assert_eq!(
            tracker.take_hint(target, 0),
            MoveSizeHint {
                in_modal: true,
                moved: true,
                settling: false,
                force_settle: false,
            }
        );
        for _ in 0..5 {
            assert_eq!(
                tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, target, |_| false),
                EventAction::Ignore
            );
        }
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, child, |t| t == target),
            EventAction::Ignore
        );

        // Releasing the window immediately triggers a single settled redraw.
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZEEND, target, |_| false),
            EventAction::Immediate
        );
        assert_eq!(
            tracker.take_hint(target, 0),
            MoveSizeHint {
                in_modal: false,
                moved: false,
                settling: false,
                force_settle: true,
            }
        );
        // force_settle is consumed once.
        assert_eq!(tracker.take_hint(target, 0), MoveSizeHint::default());

        // Non-modal geometry changes (Maximize, Win+Left, Alt+Enter) coalesce on SettleTarget.
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, target, |_| false),
            EventAction::SettleTarget
        );
        assert!(tracker.take_hint(target, 0).settling);
        tracker.set_settling(false);
        assert!(!tracker.take_hint(target, 0).settling);

        // Magpie presentation window moves are tracked just like the target window.
        let magpie = 0x300usize;
        tracker.set_presentation(magpie);
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZESTART, magpie, |_| false),
            EventAction::Ignore
        );
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, magpie, |_| false),
            EventAction::Immediate
        );
        assert!(tracker.is_moving_or_settling());
        assert_eq!(
            tracker.take_hint(target, magpie),
            MoveSizeHint {
                in_modal: true,
                moved: true,
                settling: false,
                force_settle: false,
            }
        );
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZEEND, magpie, |_| false),
            EventAction::Immediate
        );
        assert!(tracker.take_hint(target, magpie).force_settle);
        // Non-modal Magpie drag also triggers SettleTarget.
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, magpie, |_| false),
            EventAction::SettleTarget
        );
        assert!(tracker.take_hint(target, magpie).settling);
        tracker.set_settling(false);
        tracker.set_presentation(0);

        // Unrelated window movement still triggers occlusion refresh.
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_LOCATIONCHANGE, other, |_| false),
            EventAction::Dirty
        );

        // Foreground switch, minimize, or destroy clears stale movesize state.
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZESTART, target, |_| false),
            EventAction::Ignore
        );
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_FOREGROUND, other, |_| false),
            EventAction::Immediate
        );
        assert!(!tracker.take_hint(target, 0).in_modal);

        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZESTART, target, |_| false),
            EventAction::Ignore
        );
        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MINIMIZESTART, target, |_| false),
            EventAction::Immediate
        );
        assert!(!tracker.take_hint(target, 0).in_modal);

        assert_eq!(
            tracker.on_event(EVENT_SYSTEM_MOVESIZESTART, target, |_| false),
            EventAction::Ignore
        );
        assert_eq!(
            tracker.on_event(EVENT_OBJECT_DESTROY, target, |_| false),
            EventAction::Immediate
        );
        assert!(!tracker.take_hint(target, 0).in_modal);
    }

    #[test]
    fn resolve_movesize_state_handles_hooks_uipi_fallback_and_stale_recovery() {
        use super::{resolve_movesize_state, MoveSizeHint};
        use windows::Win32::Foundation::RECT;

        let initial = RECT {
            left: 100,
            top: 100,
            right: 900,
            bottom: 700,
        };
        let dragged = RECT {
            left: 350,
            top: 220,
            right: 1150,
            bottom: 820,
        };

        // Bare titlebar click (modal started, rect unchanged): hold geometry, do not hide.
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    in_modal: true,
                    moved: false,
                    ..Default::default()
                },
                Some(true),
                Some(initial),
                Some(initial),
            ),
            (true, false, false)
        );

        // Active drag confirmed by hook and kernel: hold geometry and hide UI.
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    in_modal: true,
                    moved: true,
                    ..Default::default()
                },
                Some(true),
                Some(initial),
                Some(dragged),
            ),
            (true, true, false)
        );

        // Elevated game where GetGUIThreadInfo fails (None): still trust the WinEvent hook.
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    in_modal: true,
                    moved: true,
                    ..Default::default()
                },
                None,
                Some(initial),
                Some(dragged),
            ),
            (true, true, false)
        );

        // Missed MOVESIZEEND self-heals when kernel reports GUI_INMOVESIZE == false.
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    in_modal: true,
                    moved: true,
                    ..Default::default()
                },
                Some(false),
                Some(initial),
                Some(dragged),
            ),
            (false, false, true)
        );

        // MOVESIZEEND force_settle commits immediately even if GUI_INMOVESIZE lags.
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    force_settle: true,
                    ..Default::default()
                },
                Some(true),
                Some(initial),
                Some(dragged),
            ),
            (false, false, false)
        );

        // Non-modal settling burst hides while rect actually moved, and avoids flicker if unchanged.
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    settling: true,
                    ..Default::default()
                },
                Some(false),
                Some(initial),
                Some(dragged),
            ),
            (true, true, false)
        );
        assert_eq!(
            resolve_movesize_state(
                MoveSizeHint {
                    settling: true,
                    ..Default::default()
                },
                Some(false),
                Some(initial),
                Some(initial),
            ),
            (true, false, false)
        );
    }

    #[test]
    fn sampler_holds_settled_geometry_during_movesize_and_commits_on_end() {
        use super::{CoverageExclusions, Displays, MoveSizeHint, Sampler};
        use crate::overlay_magpie::{EdgeRect, MagpieInfo};
        use windows::{core::w, Win32::UI::WindowsAndMessaging::*};

        let mut displays = Displays::default();
        let layout = displays.bounds();
        assert!(!layout.is_empty());
        let [dx, dy, _, _] = layout[0];
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                w!("STATIC"),
                w!("MoveSize fixture"),
                WS_POPUP,
                dx + 60,
                dy + 80,
                320,
                240,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            SetLayeredWindowAttributes(hwnd, Default::default(), 0, LWA_ALPHA).unwrap();
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let mut sampler = Sampler::default();
            let id = hwnd.0 as usize as u64;
            let pid = std::process::id();
            let exclusions = CoverageExclusions::default();

            let (initial, _) = sampler.sample_with_hint(
                id,
                pid,
                "",
                layout,
                &exclusions,
                MoveSizeHint::default(),
                None,
            );
            assert_eq!(initial["window_moving"], false);
            assert_eq!(initial["target_window_rect"]["left"], dx + 60);
            assert_eq!(initial["target_window_rect"]["top"], dy + 80);

            // Simulate moving the window mid-drag while a non-modal settling burst is active:
            // Sampler must hold the initial settled rect AND report window_moving = true so HUD hides.
            SetWindowPos(
                hwnd,
                None,
                dx + 220,
                dy + 190,
                400,
                300,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
            .unwrap();
            let (settling, _) = sampler.sample_with_hint(
                id,
                pid,
                "",
                layout,
                &exclusions,
                MoveSizeHint {
                    settling: true,
                    ..Default::default()
                },
                None,
            );
            assert_eq!(settling["window_moving"], true);
            assert_eq!(settling["target_window_rect"], initial["target_window_rect"]);
            assert_eq!(settling["target_client_rect"], initial["target_client_rect"]);

            // Once settled (e.g. MOVESIZEEND or settle timer), Sampler commits the new final rect.
            let (settled, _) = sampler.sample_with_hint(
                id,
                pid,
                "",
                layout,
                &exclusions,
                MoveSizeHint {
                    force_settle: true,
                    ..Default::default()
                },
                None,
            );
            assert_eq!(settled["window_moving"], false);
            assert_eq!(settled["target_window_rect"]["left"], dx + 220);
            assert_eq!(settled["target_window_rect"]["top"], dy + 190);
            assert_eq!(settled["target_window_rect"]["width"], 400);
            assert_eq!(settled["target_window_rect"]["height"], 300);

            // Magpie-scaled window moves must also hide while moving and hold settled magpie_info until settle.
            let make_magpie = |left: f64, top: f64, right: f64, bottom: f64| MagpieInfo {
                hwnd: 0xDEAD_BEEF,
                source_hwnd: id,
                window_bounds: EdgeRect { left, top, right, bottom },
                source_window_bounds: EdgeRect {
                    left: (dx + 220) as f64,
                    top: (dy + 190) as f64,
                    right: (dx + 620) as f64,
                    bottom: (dy + 490) as f64,
                },
                magpie_window_left_edge_position: left,
                magpie_window_top_edge_position: top,
                magpie_window_right_edge_position: right,
                magpie_window_bottom_edge_position: bottom,
                source_window_left_edge_position: (dx + 220) as f64,
                source_window_top_edge_position: (dy + 190) as f64,
                source_window_right_edge_position: (dx + 620) as f64,
                source_window_bottom_edge_position: (dy + 490) as f64,
            };
            let magpie_initial = make_magpie(100.0, 100.0, 1380.0, 820.0);
            let (m_init, _) = sampler.sample_with_hint(
                id,
                pid,
                "",
                layout,
                &exclusions,
                MoveSizeHint::default(),
                Some(magpie_initial.clone()),
            );
            assert_eq!(m_init["window_moving"], false);
            assert_eq!(m_init["magpie_info"]["magpieWindowLeftEdgePosition"], 100.0);

            let magpie_moved = make_magpie(320.0, 210.0, 1600.0, 930.0);
            let (m_moving, _) = sampler.sample_with_hint(
                id,
                pid,
                "",
                layout,
                &exclusions,
                MoveSizeHint {
                    settling: true,
                    ..Default::default()
                },
                Some(magpie_moved.clone()),
            );
            assert_eq!(m_moving["window_moving"], true);
            assert_eq!(m_moving["magpie_info"]["magpieWindowLeftEdgePosition"], 100.0);

            let (m_settled, _) = sampler.sample_with_hint(
                id,
                pid,
                "",
                layout,
                &exclusions,
                MoveSizeHint {
                    force_settle: true,
                    ..Default::default()
                },
                Some(magpie_moved),
            );
            assert_eq!(m_settled["window_moving"], false);
            assert_eq!(m_settled["magpie_info"]["magpieWindowLeftEdgePosition"], 320.0);

            DestroyWindow(hwnd).unwrap();
        }
    }
}
