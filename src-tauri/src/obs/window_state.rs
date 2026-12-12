//! Physical desktop coordinates for the OBS capture window and the overlay.
use crate::overlay_magpie::{magpie_info_to_renderer_json, read_native_magpie_info};
use serde_json::{json, Value};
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

fn covering_window(hwnd: HWND, exclusions: &CoverageExclusions) -> Option<CoveringWindow> {
    let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    let passthrough = WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0;
    if style & passthrough == passthrough || invisible_surface(hwnd, style) {
        return None;
    }
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    let class = String::from_utf16_lossy(&buf[..n as usize]);
    if exclusions.ignores_class(&class)
        || class.starts_with("Window_Magpie_")
        || class.starts_with("Magpie_")
        || (class.contains("Qt5") && class.contains("QWindowIcon"))
        || class.contains("CEF-OSC-WIDGET")
        || (class.contains("HwndWrapper") && class.contains("[JL;"))
    {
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
    let image = super::process::image_path(pid);
    if image.as_ref().is_some_and(|p| {
        exclusions.ignores_image(p) || (!settings && is_overlay_process(&class, p))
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

#[derive(Default)]
pub(super) struct Sampler {
    identity: Option<(u64, u32)>,
    hidden: Option<Instant>,
    exclusive: Option<Instant>,
    last_repair: Vec<usize>,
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
        let frame = self.sampler.sample(
            hwnd, pid, super::text(&state["window_info"], "title"), bounds, exclusions,
        );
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
    fn sample(
        &mut self,
        id: u64,
        expected_pid: u32,
        title: &str,
        displays: &[[i32; 4]],
        exclusions: &CoverageExclusions,
    ) -> Value {
        let identity = Some((id, expected_pid));
        if self.identity != identity {
            *self = Self {
                identity,
                ..Default::default()
            };
        }
        let hwnd = HWND(id as usize as *mut _);
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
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
        let rect = visible.then(|| window_rect(hwnd)).flatten();
        let magpie = rect
            .and_then(|_| read_native_magpie_info())
            .filter(|m| m.source_hwnd == id);
        let presentation = magpie
            .as_ref()
            .map_or(hwnd, |m| HWND(m.hwnd as usize as *mut _));
        if let (Some(r), true) = (rect, state == "active" && magpie.is_some()) {
            repair_magpie(hwnd, presentation, r, &mut self.last_repair);
        } else {
            self.last_repair.clear();
        }
        let bounds = magpie
            .as_ref()
            .map(|m| {
                let r = &m.window_bounds;
                RECT {
                    left: r.left as i32,
                    right: r.right as i32,
                    top: r.top as i32,
                    bottom: r.bottom as i32,
                }
            })
            .or(rect);
        let (occluders, covered) = bounds
            .map(|r| coverage(presentation, hwnd, r, exclusions))
            .unwrap_or_default();
        if covered && state == "background" {
            state = "obscured";
        }
        let monitor = rect.and_then(|_| monitor_rect(hwnd));
        let capture_monitor = monitor.and_then(|m| {
            displays
                .iter()
                .position(|d| *d == [m.left, m.top, m.right - m.left, m.bottom - m.top])
        });
        let screen = if presentation == hwnd {
            monitor
        } else {
            monitor_rect(presentation)
        };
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
        json!({"type":"window_state","data":state,"target_hwnd":id,"game":title,"is_fullscreen":full,
            "is_exclusive_fullscreen":sustained(&mut self.exclusive,exclusive,2),"cursor_hidden":hidden,"recommend_manual_mode":hidden,
            "overlay_monitor_bounds":screen.map(|r| json!({"left":r.left,"top":r.top,"width":r.right-r.left,"height":r.bottom-r.top})),
            "capture_monitor":capture_monitor,"target_window_rect":rect.map(rect_json),"target_client_rect":rect.and_then(|_|client_rect(hwnd)).map(rect_json),
            "magpie_info":magpie_info_to_renderer_json(magpie.as_ref()),"occlusion_rects":occluders})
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
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, w!("STATIC"), w!("Monitor tracking fixture"),
                WS_POPUP, 0, 0, 20, 20, None, None, None, None,
            ).unwrap();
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
            assert!(!exclusions.ignores_class("Chrome_WidgetWin_1"));
        }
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
}
