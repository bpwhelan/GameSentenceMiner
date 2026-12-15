//! Windows Graphics Capture backend, through the `windows-capture` crate.
//!
//! Mirrors the ScreenCaptureKit backend's shape (see `macos.rs`): a source that is
//! captured keeps a capture session running, each session publishes its newest frame
//! into a mailbox, and later captures copy that frame instead of starting again. At
//! most `MAX_SESSIONS` run at once (least recently used is stopped first), and a
//! session nobody has captured from for `SESSION_IDLE` stops itself.
//!
//! Coordinates. `Source.bounds` and `FrameInfo.source_bounds` are in the Windows
//! desktop's own space: **physical virtual-screen pixels**, top-left origin, possibly
//! negative. That is what `DWMWA_EXTENDED_FRAME_BOUNDS` and `GetMonitorInfoW` report
//! when queried in a per-monitor DPI aware context. Frames are
//! physical pixels too, so `scale_factor` is 1.0 (frame pixels per desktop unit).
//!
//! Window captures use the physical client area. Match each WGC surface to the
//! visible or outer window bounds before applying the user's game-relative crop.
//!
//! Border removal uses Windows' Borderless access request, then disables the border
//! for recording and preview sessions. If access is unavailable or denied, capture
//! keeps the system border. Cursor capture is turned off where the OS allows it.
//!
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

#[cfg(target_os = "windows")]
pub use wgc::{recording_hwnd, WgcCapture};

/// The file stem of a process image path: `C:\Games\vn.exe` -> `vn`.
pub(crate) fn image_stem(path: &str) -> Option<String> {
    let file = path.rsplit(['\\', '/']).next()?;
    let stem = match file.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => file,
    };
    (!stem.is_empty()).then(|| stem.to_string())
}

#[cfg(target_os = "windows")]
mod wgc {
    use super::image_stem;
    use crate::win_rules::{hex_handle, listable, parse_hex_handle, WindowMeta};
    use crate::pixels::{bgra_crop_to_rgba, box_downscale, crop_pixels, fit_within, unpremultiply};
    use crate::{
        crop_rect, elapsed_ms, Capabilities, CaptureBackend, CaptureError, CaptureRequest, Crop,
        Frame, FrameInfo, Platform, Rect, Result, Source, SourceId,
    };
    use gsm_window_geometry::{has_visible_owner, WindowGeometry};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
    use std::time::{Duration, Instant};

    use ::windows::core::{Interface, BOOL, PWSTR};
    use ::windows::Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind};
    use ::windows::Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus;
    use ::windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT, TRUE};
    use ::windows::Win32::Graphics::Direct3D11::{
        ID3D11Device, ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D,
        D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_STAGING,
    };
    use ::windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC;
    use ::windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED,
    };
    use ::windows::Win32::Graphics::Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO};
    use ::windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use ::windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowLongPtrW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, GWL_EXSTYLE,
    };
    use windows_capture::capture::{CaptureControl, Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame as WgcFrame;
    use windows_capture::graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl};
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window;

    /// A session nobody has captured from for this long is stopped.
    const SESSION_IDLE: Duration = Duration::from_secs(30);
    /// Sessions kept at once: the selected source, plus one the user is looking at.
    const MAX_SESSIONS: usize = 2;
    /// WGC delivers a session's first frame as soon as it starts.
    const FIRST_FRAME_WAIT: Duration = Duration::from_millis(500);
    /// Fastest a session delivers frames (20 per second, as on macOS). WGC sends
    /// nothing while the source is still, so this only bounds staleness.
    const FRAME_INTERVAL: Duration = Duration::from_millis(50);
    /// Bound allocation and PNG preview size, as macOS does.
    const MAX_PIXELS: u64 = 64_000_000;

    const PIXEL_FORMAT: &str = "RGBA8 straight alpha, top-left rows";
    const COLOR_SPACE: &str = "Display native (SDR; no embedded ICC profile)";

    fn native_error(e: impl ToString) -> CaptureError {
        CaptureError::new("native", e)
    }
    fn stale_source() -> CaptureError {
        CaptureError::new(
            "stale_source",
            "Source has closed or disconnected. Refresh sources and select again.",
        )
    }
    fn minimized() -> CaptureError {
        CaptureError::new(
            crate::WINDOW_HIDDEN,
            "Window is minimized; restore it before capturing. Occluded on-screen windows are supported.",
        )
    }

    // ----- Win32 lookups -------------------------------------------------------------

    fn hwnd(raw: usize) -> HWND {
        HWND(raw as *mut c_void)
    }
    fn desktop_rect(r: RECT) -> Rect {
        Rect {
            x: r.left.into(),
            y: r.top.into(),
            width: (r.right - r.left).into(),
            height: (r.bottom - r.top).into(),
        }
    }
    fn window_pid(h: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
        pid
    }
    fn window_text(h: HWND) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe { GetWindowTextW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, buf.len() as i32) as usize])
    }
    fn class_name(h: HWND) -> String {
        let mut buf = [0u16; 256];
        let n = unsafe { GetClassNameW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, buf.len() as i32) as usize])
    }
    fn is_cloaked(h: HWND) -> bool {
        let mut cloaked = 0u32;
        unsafe {
            DwmGetWindowAttribute(
                h,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
        }
        .is_ok()
            && cloaked != 0
    }
    fn process_stem(pid: u32) -> Option<String> {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let named = unsafe {
            QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut size,
            )
        };
        let _ = unsafe { CloseHandle(process) };
        named.ok()?;
        image_stem(&String::from_utf16_lossy(&buf[..size as usize]))
    }

    unsafe extern "system" fn collect_window(h: HWND, data: LPARAM) -> BOOL {
        let found = unsafe { &mut *(data.0 as *mut Vec<usize>) };
        found.push(h.0 as usize);
        TRUE
    }
    /// Every top-level window, front to back.
    fn top_level_windows() -> Result<Vec<usize>> {
        let mut found: Vec<usize> = Vec::new();
        unsafe {
            EnumWindows(
                Some(collect_window),
                LPARAM(&mut found as *mut Vec<usize> as isize),
            )
        }
        .map_err(native_error)?;
        Ok(found)
    }

    fn monitors() -> Result<Vec<usize>> {
        Ok(Monitor::enumerate()
            .map_err(native_error)?
            .iter()
            .map(|m| m.as_raw_hmonitor() as usize)
            .collect())
    }
    /// The monitor's rectangle in physical virtual-screen pixels.
    fn monitor_rect(raw: usize) -> Option<Rect> {
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        unsafe { GetMonitorInfoW(HMONITOR(raw as *mut c_void), &mut info) }
            .as_bool()
            .then(|| desktop_rect(info.rcMonitor))
    }

    fn window_source(raw: usize, own_pid: u32) -> Option<Source> {
        let h = hwnd(raw);
        let visible = unsafe { IsWindowVisible(h) }.as_bool();
        if !visible {
            return None;
        }
        let title = window_text(h);
        let class = class_name(h);
        let minimized = unsafe { IsIconic(h) }.as_bool();
        let bounds = if minimized {
            None
        } else {
            Some(desktop_rect(WindowGeometry::read(h).ok()?.client))
        };
        let pid = window_pid(h);
        let meta = WindowMeta {
            visible,
            iconic: minimized,
            cloaked: is_cloaked(h),
            has_visible_owner: has_visible_owner(h),
            tool_window: false,
            app_window: false,
            title_nonempty: !title.trim().is_empty(),
            class_name: &class,
            pid,
            own_pid,
            width: bounds.map_or(0., |r| r.width),
            height: bounds.map_or(0., |r| r.height),
        }
        .with_ex_style(unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u32);
        if !listable(&meta) {
            return None;
        }
        Some(Source {
            id: SourceId::window(Platform::Windows, hex_handle(raw), pid).to_string(),
            kind: "window",
            name: title,
            app: process_stem(pid),
            window_class: Some(class),
            // A minimized window's rectangle is the iconic placeholder, not where it
            // will be: say nothing rather than something wrong.
            bounds,
            on_screen: Some(!minimized),
        })
    }

    fn display_source(index: usize, raw: usize) -> Option<Source> {
        let bounds = monitor_rect(raw)?;
        let name = Monitor::from_raw_hmonitor(raw as *mut c_void)
            .name()
            .ok()
            .filter(|n| !n.trim().is_empty());
        Some(Source {
            id: SourceId::display(Platform::Windows, hex_handle(raw)).to_string(),
            kind: "display",
            name: match name {
                Some(n) => format!("Display {} ({n})", index + 1),
                None => format!("Display {}", index + 1),
            },
            app: None,
            window_class: None,
            bounds: Some(bounds),
            on_screen: Some(true),
        })
    }

    // ----- Targets ------------------------------------------------------------------

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Target {
        Window { hwnd: usize, pid: u32 },
        Display { hmonitor: usize },
    }

    fn parse_target(id: &str) -> Result<Target> {
        let parsed = SourceId::parse(id)
            .filter(|p| p.platform() == Platform::Windows)
            .ok_or_else(stale_source)?;
        let raw = parse_hex_handle(parsed.handle()).ok_or_else(stale_source)?;
        Ok(match parsed {
            SourceId::Display { .. } => Target::Display { hmonitor: raw },
            SourceId::Window { pid, .. } => Target::Window {
                hwnd: raw,
                pid: pid.ok_or_else(stale_source)?,
            },
        })
    }

    /// Resolve the window and verify its owning process and current visibility.
    pub fn recording_hwnd(id: &str) -> Result<usize> {
        let target = parse_target(id)?;
        check_target(target)?;
        match target {
            Target::Window { hwnd, .. } => Ok(hwnd),
            Target::Display { .. } => Err(native_error("Direct recording requires a window")),
        }
    }

    /// Whether the target still exists and can deliver pixels now.
    ///
    /// Handles are reused: a window id names the window only while the same process
    /// still owns that `HWND`, and a display id only while that monitor is attached.
    fn check_target(target: Target) -> Result<()> {
        match target {
            Target::Window { hwnd: raw, pid } => {
                let h = hwnd(raw);
                if !unsafe { IsWindow(Some(h)) }.as_bool() || window_pid(h) != pid {
                    return Err(stale_source());
                }
                if unsafe { IsIconic(h) }.as_bool() {
                    return Err(minimized());
                }
                // On another virtual desktop: Windows Graphics Capture would wait out its
                // timeout for frames DWM is not composing.
                if is_cloaked(h) {
                    return Err(CaptureError::new(
                        crate::WINDOW_HIDDEN,
                        "Window is on another desktop; switch to that desktop to read it.",
                    ));
                }
            }
            Target::Display { hmonitor } => {
                if !monitors()?.contains(&hmonitor) {
                    return Err(stale_source());
                }
            }
        }
        Ok(())
    }

    // ----- Sessions -----------------------------------------------------------------

    /// One frame, already converted to tightly packed RGBA (still premultiplied).
    struct LatestFrame {
        pixels: Vec<u8>,
        /// Full WGC surface size and the rectangle actually copied from it.
        width: u32,
        height: u32,
        readback: [u32; 4],
        /// Increases by one per frame; the first is 1.
        generation: u64,
    }

    /// The newest frame as WGC delivered it, copied on the GPU into a texture the CPU
    /// can map. Reading it back and converting it waits for a capture that asks: a
    /// game presenting 20 frames a second would otherwise cost a full readback and
    /// conversion each (about a CPU core at 6880×2880, #40) for frames nobody reads.
    struct GpuFrame {
        texture: ID3D11Texture2D,
        context: ID3D11DeviceContext,
        width: u32,
        height: u32,
        readback: [u32; 4],
        generation: u64,
    }

    // SAFETY: the texture is only touched under `Slot::frames`, and the device's
    // immediate context is multithread-protected before a frame is kept on the GPU
    // (`Handler::protected`), so the capture thread may map it.
    unsafe impl Send for GpuFrame {}

    impl GpuFrame {
        fn read(&self) -> Option<LatestFrame> {
            let [_, _, width, height] = self.readback;
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe {
                self.context
                    .Map(&self.texture, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .ok()?;
            }
            // Mapped staging textures pad rows to the driver's pitch.
            let stride = mapped.RowPitch as usize;
            let row_bytes = width as usize * 4;
            let pixels = (stride >= row_bytes && !mapped.pData.is_null()).then(|| {
                let len = stride * (height as usize - 1) + row_bytes;
                let raw = unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, len) };
                bgra_crop_to_rgba(raw, stride, [0, 0, width, height])
            });
            unsafe { self.context.Unmap(&self.texture, 0) };
            Some(LatestFrame {
                pixels: pixels?,
                width: self.width,
                height: self.height,
                readback: self.readback,
                generation: self.generation,
            })
        }
    }

    fn staging_texture(
        device: &ID3D11Device,
        source: &D3D11_TEXTURE2D_DESC,
        width: u32,
        height: u32,
    ) -> ::windows::core::Result<Option<ID3D11Texture2D>> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: source.Format,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut texture = None;
        unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture))? };
        Ok(texture)
    }

    #[derive(Default)]
    struct Frames {
        gpu: Option<GpuFrame>,
        /// The last frame read back, reused until a newer one arrives.
        latest: Option<Arc<LatestFrame>>,
    }

    impl Frames {
        fn newest(&self) -> u64 {
            self.gpu
                .as_ref()
                .map(|g| g.generation)
                .max(self.latest.as_ref().map(|f| f.generation))
                .unwrap_or(0)
        }
        /// The newest frame as pixels, reading the GPU copy back if it is newer.
        fn resolve(&mut self) -> Option<Arc<LatestFrame>> {
            if let Some(gpu) = &self.gpu {
                if self.latest.as_ref().is_none_or(|f| f.generation < gpu.generation) {
                    if let Some(frame) = gpu.read() {
                        self.latest = Some(Arc::new(frame));
                    }
                }
            }
            self.latest.clone()
        }
    }

    /// What a session's handler shares with captures and with its idle timer.
    #[derive(Default)]
    struct Slot {
        frames: Mutex<Frames>,
        arrived: Condvar,
        generation: AtomicU64,
        /// The session has stopped, failed, or its item closed: nothing more comes.
        ended: AtomicBool,
        /// The item itself closed (window destroyed, monitor detached).
        closed: AtomicBool,
        used: Mutex<Option<Instant>>,
    }

    impl Slot {
        fn touch(&self) {
            *self.used.lock().unwrap() = Some(Instant::now());
        }
        fn idle_for(&self) -> Duration {
            self.used
                .lock()
                .unwrap()
                .map_or(Duration::ZERO, |at| at.elapsed())
        }
        fn end(&self) {
            self.ended.store(true, Ordering::SeqCst);
            self.arrived.notify_all();
        }
        /// The newest frame newer than generation `after`, waiting up to `limit`.
        fn wait_newer(&self, after: u64, limit: Duration) -> Option<Arc<LatestFrame>> {
            let frames = self.frames.lock().unwrap();
            let (mut frames, _) = self
                .arrived
                .wait_timeout_while(frames, limit, |frames| {
                    frames.newest() <= after && !self.ended.load(Ordering::SeqCst)
                })
                .unwrap();
            frames.resolve().filter(|f| f.generation > after)
        }
        fn current(&self) -> Option<Arc<LatestFrame>> {
            self.frames.lock().unwrap().resolve()
        }
    }

    /// Runs on the session's own thread (windows-capture's message loop).
    struct Handler {
        slot: Arc<Slot>,
        target: Target,
        crop: Option<Crop>,
        /// The immediate context is multithread-protected, so frames may stay on the
        /// GPU for the capture thread to map. Without it (it never fails on the
        /// Windows versions WGC runs on), each frame is read back here as before.
        protected: Option<bool>,
    }

    impl GraphicsCaptureApiHandler for Handler {
        type Flags = (Arc<Slot>, Target, Option<Crop>);
        type Error = String;

        fn new(ctx: Context<Self::Flags>) -> std::result::Result<Self, Self::Error> {
            Ok(Self {
                slot: ctx.flags.0,
                target: ctx.flags.1,
                crop: ctx.flags.2,
                protected: None,
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut WgcFrame,
            _control: InternalCaptureControl,
        ) -> std::result::Result<(), Self::Error> {
            let (width, height) = (frame.width(), frame.height());
            if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
                return Ok(());
            }
            let readback = match self.crop {
                None => [0, 0, width, height],
                Some(crop) => {
                    let source = match self.target {
                        Target::Display { .. } => [0, 0, width, height],
                        Target::Window { hwnd: raw, .. } => {
                            let Some(client) = WindowGeometry::read(hwnd(raw))
                                .ok()
                                .and_then(|g| g.client_region(width, height))
                            else {
                                // The WGC surface is catching up to a resize.
                                return Ok(());
                            };
                            client
                        }
                    };
                    absolute_crop(source, Some(crop)).map_err(|e| e.message)?
                }
            };
            let [x, y, w, h] = readback;
            let context = frame.device_context();
            let protected = *self.protected.get_or_insert_with(|| {
                context
                    .cast::<ID3D11Multithread>()
                    .map(|m| unsafe { m.SetMultithreadProtected(true) })
                    .is_ok()
            });
            {
                let mut frames = self.slot.frames.lock().unwrap();
                // One staging texture per session, replaced when the source resizes.
                let reuse = frames
                    .gpu
                    .take()
                    .filter(|g| g.readback[2..] == readback[2..])
                    .map(|g| g.texture);
                let texture = match reuse {
                    Some(texture) => texture,
                    None => match staging_texture(frame.device(), frame.desc(), w, h) {
                        Ok(Some(texture)) => texture,
                        Ok(None) => return Ok(()),
                        Err(e) => return Err(e.to_string()),
                    },
                };
                if readback == [0, 0, width, height] {
                    unsafe { context.CopyResource(&texture, frame.as_raw_texture()) };
                } else {
                    let region = D3D11_BOX {
                        left: x, top: y, front: 0,
                        right: x + w, bottom: y + h, back: 1,
                    };
                    unsafe {
                        context.CopySubresourceRegion(
                            &texture, 0, 0, 0, 0, frame.as_raw_texture(), 0, Some(&region),
                        );
                    }
                }
                let generation = self.slot.generation.fetch_add(1, Ordering::SeqCst) + 1;
                frames.gpu = Some(GpuFrame {
                    texture,
                    context: context.clone(),
                    width,
                    height,
                    readback,
                    generation,
                });
                if !protected {
                    frames.resolve();
                }
            }
            self.slot.arrived.notify_all();
            Ok(())
        }

        fn on_closed(&mut self) -> std::result::Result<(), Self::Error> {
            self.slot.closed.store(true, Ordering::SeqCst);
            self.slot.end();
            Ok(())
        }
    }

    type Control = CaptureControl<Handler, String>;

    /// One running capture session.
    struct Session {
        slot: Arc<Slot>,
        control: Arc<Mutex<Option<Control>>>,
    }

    impl Session {
        fn alive(&self) -> bool {
            !self.slot.ended.load(Ordering::SeqCst)
                && self
                    .control
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|c| !c.is_finished())
        }
        fn stop(&self) {
            stop_control(&self.slot, &self.control);
        }
    }

    fn stop_control(slot: &Slot, control: &Mutex<Option<Control>>) {
        slot.end();
        // Take it out first: `stop` joins the session thread.
        let taken = control.lock().unwrap().take();
        if let Some(control) = taken {
            let _ = control.stop();
        }
    }

    fn border_settings() -> DrawBorderSettings {
        static BORDER: OnceLock<DrawBorderSettings> = OnceLock::new();
        *BORDER.get_or_init(|| {
            if !GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false) {
                return DrawBorderSettings::Default;
            }
            match GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless)
                .and_then(|request| request.join())
            {
                Ok(AppCapabilityAccessStatus::Allowed) => {
                    eprintln!("GSM capture: Windows granted borderless capture access");
                    DrawBorderSettings::WithoutBorder
                }
                Ok(status) => {
                    eprintln!("GSM capture: Windows requires the capture border (access={status:?})");
                    DrawBorderSettings::Default
                }
                Err(error) => {
                    eprintln!("GSM capture: borderless access unavailable; keeping the system border: {error}");
                    DrawBorderSettings::Default
                }
            }
        })
    }

    fn start_session(target: Target, crop: Option<Crop>) -> Result<Session> {
        let slot = Arc::new(Slot::default());
        slot.touch();
        // Older Windows 10 builds lack these properties; the library refuses a
        // non-default setting it cannot apply, so ask before setting either.
        let cursor = if GraphicsCaptureApi::is_cursor_settings_supported().unwrap_or(false) {
            CursorCaptureSettings::WithoutCursor
        } else {
            CursorCaptureSettings::Default
        };
        let interval =
            if GraphicsCaptureApi::is_minimum_update_interval_supported().unwrap_or(false) {
                MinimumUpdateIntervalSettings::Custom(FRAME_INTERVAL)
            } else {
                MinimumUpdateIntervalSettings::Default
            };
        let border = border_settings();
        let control = match target {
            Target::Window { hwnd: raw, .. } => Handler::start_free_threaded(Settings::new(
                Window::from_raw_hwnd(raw as *mut c_void),
                cursor,
                border,
                SecondaryWindowSettings::Default,
                interval,
                DirtyRegionSettings::Default,
                ColorFormat::Bgra8,
                (slot.clone(), target, crop),
            )),
            Target::Display { hmonitor } => Handler::start_free_threaded(Settings::new(
                Monitor::from_raw_hmonitor(hmonitor as *mut c_void),
                cursor,
                border,
                SecondaryWindowSettings::Default,
                interval,
                DirtyRegionSettings::Default,
                ColorFormat::Bgra8,
                (slot.clone(), target, crop),
            )),
        }
        .map_err(native_error)?;
        let control = Arc::new(Mutex::new(Some(control)));

        // Stop the session once nobody has captured from it for a while, or reap it
        // once it has ended on its own (closed item, lost device). The timer holds the
        // session itself, so this runs even if the backend is never called again.
        let (timer_slot, timer_control) = (slot.clone(), control.clone());
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let finished = timer_control
                .lock()
                .unwrap()
                .as_ref()
                .is_none_or(|c| c.is_finished());
            if finished
                || timer_slot.ended.load(Ordering::SeqCst)
                || timer_slot.idle_for() > SESSION_IDLE
            {
                stop_control(&timer_slot, &timer_control);
                return;
            }
        });
        Ok(Session { slot, control })
    }

    /// The newest frame and the part of it that is the source, with its bounds.
    struct Located {
        frame: Arc<LatestFrame>,
        /// `[x, y, w, h]` of the visible source inside `frame`.
        region: [u32; 4],
        bounds: Option<Rect>,
    }

    fn absolute_crop(source: [u32; 4], crop: Option<Crop>) -> Result<[u32; 4]> {
        let [x, y, w, h] = crop_rect(crop, source[2], source[3])?;
        Ok([source[0] + x, source[1] + y, w, h])
    }

    fn locate(
        target: Target,
        crop: Option<Crop>,
        slot: &Slot,
        frame: Arc<LatestFrame>,
    ) -> Result<Located> {
        match target {
            Target::Display { hmonitor } => Ok(Located {
                region: [0, 0, frame.width, frame.height],
                bounds: monitor_rect(hmonitor),
                frame,
            }),
            Target::Window { hwnd: raw, .. } => {
                let h = hwnd(raw);
                let mut frame = frame;
                for attempt in 0..2 {
                    let geometry = WindowGeometry::read(h).map_err(native_error)?;
                    let client = geometry.client_region(frame.width, frame.height);
                    if let Some(region) = client.filter(|r| {
                        crop.is_none() || absolute_crop(*r, crop).ok() == Some(frame.readback)
                    }) {
                        return Ok(Located {
                            frame,
                            region,
                            bounds: Some(desktop_rect(geometry.client)),
                        });
                    }
                    // Just resized: the newest frame predates the new size. WGC
                    // recreates its pool and sends one of the new size; wait once.
                    if attempt == 0 {
                        match slot.wait_newer(frame.generation, FIRST_FRAME_WAIT) {
                            Some(newer) => frame = newer,
                            None => break,
                        }
                    }
                }
                Err(CaptureError::new("unavailable", "Game client geometry changed during capture"))
            }
        }
    }

    struct Timings {
        start: Instant,
        resolve_ms: f64,
        acquisition_ms: f64,
    }

    /// Crop (relative to the visible source), optionally shrink so the longest edge
    /// is at most `edge`, and convert to straight alpha.
    fn compose(
        source_id: &str,
        located: &Located,
        crop: Option<Crop>,
        edge: Option<u32>,
        timings: Timings,
    ) -> Result<Frame> {
        let [rx, ry, rw, rh] = located.region;
        if rw == 0 || rh == 0 || u64::from(rw) * u64::from(rh) > MAX_PIXELS {
            return Err(CaptureError::new(
                "dimensions",
                "Invalid or larger than 64 megapixel source",
            ));
        }
        let crop = crop_rect(crop, rw, rh)?;
        let copying = Instant::now();
        let frame = &located.frame;
        let absolute = [rx + crop[0], ry + crop[1], crop[2], crop[3]];
        let mut pixels = if absolute == frame.readback {
            frame.pixels.clone()
        } else if frame.readback == [0, 0, frame.width, frame.height] {
            crop_pixels(&frame.pixels, frame.width, absolute)
        } else {
            return Err(CaptureError::new(
                "unavailable",
                "Capture geometry changed during readback",
            ));
        };
        let (mut info_crop, mut full, mut scale) = (crop, (rw, rh), 1.0);
        if let Some(edge) = edge {
            let (w, h) = fit_within(crop[2], crop[3], edge);
            if (w, h) != (crop[2], crop[3]) {
                // Average premultiplied pixels, then unpremultiply: the right order.
                pixels = box_downscale(&pixels, crop[2], crop[3], w, h);
            }
            scale = f64::from(w) / f64::from(rw);
            info_crop = [0, 0, w, h];
            full = (w, h);
        }
        // WGC's BGRA8 surfaces are premultiplied. PNG and OCR expect straight alpha.
        unpremultiply(&mut pixels);
        let [_, _, w, h] = info_crop;
        Ok(Frame {
            info: FrameInfo {
                source_id: source_id.to_string(),
                width: w,
                height: h,
                stride: w as usize * 4,
                full_width: full.0,
                full_height: full.1,
                crop_pixels: info_crop,
                scale_factor: scale,
                source_bounds: located.bounds,
                pixel_format: PIXEL_FORMAT,
                color_space: COLOR_SPACE,
                resolve_ms: timings.resolve_ms,
                acquisition_ms: timings.acquisition_ms,
                pixels_ms: elapsed_ms(copying),
                total_ms: elapsed_ms(timings.start),
            },
            pixels,
        })
    }

    fn no_frame(target: Target, slot: &Slot) -> CaptureError {
        if slot.closed.load(Ordering::SeqCst) {
            return stale_source();
        }
        match target {
            Target::Window { .. } => CaptureError::new(
                "unavailable",
                "Window produced no image; it may be hidden or on another desktop. Bring it into view before capturing.",
            ),
            Target::Display { .. } => native_error("Display produced no image in time; retry"),
        }
    }

    pub struct WgcCapture {
        // Raw OCR/preview reads can coexist with a cropped recording.
        sessions: HashMap<(String, Option<Crop>), Session>,
        composed: Option<ComposedFrame>,
    }

    struct ComposedFrame {
        surface: Weak<LatestFrame>,
        region: [u32; 4],
        frame: Weak<Frame>,
    }

    impl WgcCapture {
        pub fn new() -> Self {
            Self {
                sessions: HashMap::new(),
                composed: None,
            }
        }

        fn locate_request(&mut self, request: &CaptureRequest) -> Result<(Located, Timings)> {
            let start = Instant::now();
            let target = parse_target(&request.source_id)?;
            if let Err(error) = check_target(target) {
                if matches!(error.code, "stale_source" | crate::WINDOW_HIDDEN) {
                    self.sessions.retain(|(id, _), session| {
                        if id != &request.source_id {
                            return true;
                        }
                        session.stop();
                        false
                    });
                }
                return Err(error);
            }
            if let Some(crop) = request.crop {
                crop_rect(Some(crop), crop.reference_width, crop.reference_height)?;
            }
            let slot = self.session((request.source_id.clone(), request.crop), target)?;
            let resolve_ms = elapsed_ms(start);
            let acquisition = Instant::now();
            let frame = slot
                .wait_newer(0, FIRST_FRAME_WAIT)
                .ok_or_else(|| no_frame(target, &slot))?;
            let located = locate(target, request.crop, &slot, frame)?;
            let timings = Timings {
                start,
                resolve_ms,
                acquisition_ms: elapsed_ms(acquisition),
            };
            Ok((located, timings))
        }

        fn drop_session(&mut self, key: &(String, Option<Crop>)) {
            if let Some(session) = self.sessions.remove(key) {
                session.stop();
            }
        }

        /// Make room for one more session, stopping the one used longest ago.
        fn evict_for_new_session(&mut self) {
            let dead: Vec<_> = self
                .sessions
                .iter()
                .filter(|(_, s)| !s.alive())
                .map(|(id, _)| id.clone())
                .collect();
            for id in dead {
                self.drop_session(&id);
            }
            while self.sessions.len() >= MAX_SESSIONS {
                let oldest = self
                    .sessions
                    .iter()
                    .max_by_key(|(_, s)| s.slot.idle_for())
                    .map(|(id, _)| id.clone());
                match oldest {
                    Some(id) => self.drop_session(&id),
                    None => break,
                }
            }
        }

        /// The running session for a source, started (or restarted) if need be.
        fn session(&mut self, key: (String, Option<Crop>), target: Target) -> Result<Arc<Slot>> {
            if self.sessions.get(&key).is_some_and(|s| !s.alive()) {
                self.drop_session(&key);
            }
            if !self.sessions.contains_key(&key) {
                self.evict_for_new_session();
                let session = start_session(target, key.1)?;
                self.sessions.insert(key.clone(), session);
            }
            let slot = self.sessions[&key].slot.clone();
            slot.touch();
            Ok(slot)
        }
    }

    impl Default for WgcCapture {
        fn default() -> Self {
            Self::new()
        }
    }

    impl CaptureBackend for WgcCapture {
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                backend: "windows-graphics-capture",
                enumeration: true,
                system_picker_required: false,
                retained_session: true,
            }
        }
        fn permission(&self) -> &'static str {
            // Desktop apps need no OS consent for WGC capture.
            "granted"
        }
        fn request_permission(&self) -> bool {
            true
        }
        fn enumerate(&mut self) -> Result<Vec<Source>> {
            let own_pid = std::process::id();
            let mut result: Vec<_> = monitors()?
                .into_iter()
                .enumerate()
                .filter_map(|(i, raw)| display_source(i, raw))
                .collect();
            result.extend(
                top_level_windows()?
                    .into_iter()
                    .filter_map(|raw| window_source(raw, own_pid)),
            );
            Ok(result)
        }
        fn capture(&mut self, request: &CaptureRequest) -> Result<Frame> {
            let (located, timings) = self.locate_request(request)?;
            compose(&request.source_id, &located, request.crop, None, timings)
        }
        fn capture_shared(&mut self, request: &CaptureRequest) -> Result<Arc<Frame>> {
            let (located, timings) = self.locate_request(request)?;
            // A surface belongs to one source/crop session. Check geometry too:
            // moving the window can change its desktop bounds without a new image.
            let surface = Arc::downgrade(&located.frame);
            if let Some(frame) = self.composed.as_ref()
                .filter(|c| c.surface.ptr_eq(&surface) && c.region == located.region)
                .and_then(|c| c.frame.upgrade())
                .filter(|f| f.info.source_bounds == located.bounds)
            {
                return Ok(frame);
            }
            let frame = Arc::new(compose(
                &request.source_id,
                &located,
                request.crop,
                None,
                timings,
            )?);
            self.composed = Some(ComposedFrame {
                surface,
                region: located.region,
                frame: Arc::downgrade(&frame),
            });
            Ok(frame)
        }
        fn thumbnail(&mut self, source_id: &str, edge: u32) -> Result<Frame> {
            let start = Instant::now();
            let target = parse_target(source_id)?;
            check_target(target)?;
            let resolve_ms = elapsed_ms(start);
            let acquisition = Instant::now();
            // Reuse a running session's frame without touching it: a thumbnail must
            // not keep a session alive, nor evict the one the user selected.
            let running = self
                .sessions
                .get(&(source_id.to_owned(), None))
                .filter(|s| s.alive())
                .and_then(|s| s.slot.current().map(|f| (s.slot.clone(), f)));
            let located = match running {
                Some((slot, frame)) => locate(target, None, &slot, frame),
                None => {
                    let session = start_session(target, None)?;
                    let located = session.slot.wait_newer(0, FIRST_FRAME_WAIT)
                        .ok_or_else(|| no_frame(target, &session.slot))
                        .and_then(|frame| locate(target, None, &session.slot, frame));
                    session.stop();
                    located
                }
            }?;
            compose(
                source_id,
                &located,
                None,
                Some(edge.max(1)),
                Timings {
                    start,
                    resolve_ms,
                    acquisition_ms: elapsed_ms(acquisition),
                },
            )
        }
        fn close(&mut self) {
            for (_, session) in self.sessions.drain() {
                session.stop();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_image_stems() {
        assert_eq!(image_stem(r"C:\Games\Novel\vn.exe").as_deref(), Some("vn"));
        assert_eq!(
            image_stem(r"C:\Program Files\App\my.app.exe").as_deref(),
            Some("my.app")
        );
        assert_eq!(image_stem("noext").as_deref(), Some("noext"));
        assert_eq!(image_stem(r"C:\dir\.hidden").as_deref(), Some(".hidden"));
        assert_eq!(image_stem(r"C:\dir\"), None);
    }
}
