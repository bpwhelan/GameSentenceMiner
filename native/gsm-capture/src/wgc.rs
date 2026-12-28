//! A persistent WGC session. Keep only the latest GPU frame; copy pixels to the
//! CPU when OCR asks, rather than rebuilding capture or reading back at 60+ FPS.
use gsm_ocr_frame::GrayMode;
use gsm_window_geometry::WindowGeometry;
use image::{DynamicImage, GrayImage, RgbaImage};
#[cfg(wgc_gray_shader)]
mod gray;
use std::{
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};
use windows::{
    core::{factory, IInspectable, Interface},
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
            GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::{HMODULE, HWND},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::*,
            Dxgi::IDXGIDevice,
            Gdi::{MonitorFromPoint, HMONITOR, MONITOR_DEFAULTTONEAREST},
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
    },
};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Target {
    Window(u64),
    Monitor(usize),
}
impl Target {
    pub fn monitor(bounds: [f64; 4]) -> Self {
        let point = windows::Win32::Foundation::POINT {
            x: (bounds[0] + bounds[2] / 2.) as i32,
            y: (bounds[1] + bounds[3] / 2.) as i32,
        };
        Self::Monitor(unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST) }.0 as usize)
    }
}
// Weak registry entries do not keep capture alive after its final consumer stops.
type Handle = Arc<Mutex<Session>>;
fn registry() -> &'static Mutex<std::collections::HashMap<Target, std::sync::Weak<Mutex<Session>>>>
{
    static SESSIONS: std::sync::OnceLock<
        Mutex<std::collections::HashMap<Target, std::sync::Weak<Mutex<Session>>>>,
    > = std::sync::OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}
static CREATED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static READBACKS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static REUSED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub fn statistics() -> [u64; 3] {
    use std::sync::atomic::Ordering::Relaxed;
    [
        CREATED.load(Relaxed),
        READBACKS.load(Relaxed),
        REUSED.load(Relaxed),
    ]
}
static GPU_GRAY_READS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn gpu_gray_readbacks() -> u64 {
    GPU_GRAY_READS.load(std::sync::atomic::Ordering::Relaxed)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct GrayRequest {
    mode: GrayMode,
    // Match the replay backend's straight-alpha pixels for its Windows sources.
    straight: bool,
}

impl GrayRequest {
    fn cpu(self, mut image: RgbaImage, mut output: GrayImage) -> GrayImage {
        if self.straight {
            // The fallback owns the staging copy. Never unpremultiply a
            // color image still held by another consumer.
            for [r, g, b, a] in image.as_mut().as_chunks_mut::<4>().0 {
                let alpha = u32::from(*a);
                if (1..255).contains(&alpha) {
                    for channel in [r, g, b] {
                        *channel = ((u32::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
                    }
                }
            }
        }
        self.mode.write(output.as_mut(), image.as_raw());
        output
    }
}

type Pixels = Arc<DynamicImage>;

pub struct Capture {
    session: Option<(Target, Handle)>,
    consumer: u64,
}
impl Default for Capture {
    fn default() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        Self {
            session: None,
            consumer: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        }
    }
}
impl Drop for Capture {
    fn drop(&mut self) {
        self.clear();
    }
}
impl Capture {
    // Session pacing is shared: don't let a slow OCR consumer throttle another
    // subscriber. Pull-only CPU readback remains independent of GPU callbacks.
    pub fn set_interval(&self, interval: Duration) {
        if let Some((_, session)) = &self.session {
            let mut session = session.lock().unwrap();
            if session.consumers.insert(self.consumer, interval) != Some(interval) {
                session.pace();
            }
        }
    }
    pub fn clear(&mut self) {
        if let Some((_, session)) = self.session.take() {
            let mut session = session.lock().unwrap();
            session.consumers.remove(&self.consumer);
            session.pace();
        }
    }
    pub fn window(&mut self, id: u64) -> Result<(Arc<DynamicImage>, [f64; 4]), String> {
        self.window_pixels(id, None)
    }
    pub fn window_gray(
        &mut self,
        id: u64,
        mode: GrayMode,
    ) -> Result<(GrayImage, [f64; 4]), String> {
        self.window_gray_shared(id, mode)
            .map(|(image, rect)| (Arc::unwrap_or_clone(image).into_luma8(), rect))
    }
    pub fn window_gray_shared(
        &mut self,
        id: u64,
        mode: GrayMode,
    ) -> Result<(Arc<DynamicImage>, [f64; 4]), String> {
        self.window_pixels(
            id,
            Some(GrayRequest {
                mode,
                straight: false,
            }),
        )
    }
    pub fn native_gray(&mut self, source: &str, mode: GrayMode) -> Result<GrayImage, String> {
        self.native_gray_shared(source, mode)
            .map(|image| Arc::unwrap_or_clone(image).into_luma8())
    }
    /// Resolve the pinned native source, including its process identity. Keep
    /// replay's straight-alpha convention when using WGC directly in the host.
    pub fn native_gray_shared(
        &mut self,
        source: &str,
        mode: GrayMode,
    ) -> Result<Arc<DynamicImage>, String> {
        use windows::Win32::{
            Graphics::Gdi::{GetMonitorInfoW, MONITORINFO},
            UI::WindowsAndMessaging::GetWindowThreadProcessId,
        };
        let mut fields = source.split(':');
        let (Some("windows"), Some(kind), Some(handle)) =
            (fields.next(), fields.next(), fields.next())
        else {
            return Err("Expected a Windows capture source".into());
        };
        let id = usize::from_str_radix(handle.trim_start_matches("0x"), 16)
            .ok()
            .filter(|&id| id != 0)
            .ok_or("Invalid capture handle")?;
        let request = Some(GrayRequest {
            mode,
            straight: true,
        });
        match kind {
            "window" => {
                let pid = fields
                    .next()
                    .and_then(|v| v.parse::<u32>().ok())
                    .filter(|&pid| pid != 0 && fields.next().is_none())
                    .ok_or("Missing capture process")?;
                let valid = || {
                    let mut owner = 0;
                    unsafe {
                        GetWindowThreadProcessId(HWND(id as *mut _), Some(&mut owner));
                    }
                    owner == pid
                };
                if valid() {
                    let (frame, _) = self.window_pixels(id as u64, request)?;
                    if valid() {
                        return Ok(frame);
                    }
                }
                self.clear();
                Err("Capture window owner changed".into())
            }
            "display" if fields.next().is_none() => {
                let mut info = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if !unsafe { GetMonitorInfoW(HMONITOR(id as *mut _), &mut info) }.as_bool() {
                    return Err("Capture display disconnected".into());
                }
                let rect = info.rcMonitor;
                self.grab_region(Target::Monitor(id), request, |w, h| {
                    (w == (rect.right - rect.left) as u32 && h == (rect.bottom - rect.top) as u32)
                        .then_some([0, 0, w, h])
                })
            }
            _ => Err("Unsupported Windows capture source".into()),
        }
    }
    fn window_pixels(
        &mut self,
        id: u64,
        gray: Option<GrayRequest>,
    ) -> Result<(Pixels, [f64; 4]), String> {
        use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindow};
        let hwnd = HWND(id as usize as *mut _);
        if unsafe { !IsWindow(Some(hwnd)).as_bool() || IsIconic(hwnd).as_bool() } {
            self.clear();
            return Err("Capture target is closed or minimized".into());
        }
        let geometry = WindowGeometry::read(hwnd).map_err(|e| e.to_string())?;
        let image = self.grab_region(Target::Window(id), gray, |w, h| {
            geometry.client_region(w, h)
        })?;
        Ok((image, geometry.client_bounds()))
    }
    pub(crate) fn monitor(&mut self, bounds: [f64; 4]) -> Result<Pixels, String> {
        self.monitor_pixels(bounds, None)
    }
    pub fn monitor_gray(&mut self, bounds: [f64; 4], mode: GrayMode) -> Result<GrayImage, String> {
        self.monitor_gray_shared(bounds, mode)
            .map(|image| Arc::unwrap_or_clone(image).into_luma8())
    }
    pub fn monitor_gray_shared(
        &mut self,
        bounds: [f64; 4],
        mode: GrayMode,
    ) -> Result<Arc<DynamicImage>, String> {
        self.monitor_pixels(
            bounds,
            Some(GrayRequest {
                mode,
                straight: false,
            }),
        )
    }
    fn monitor_pixels(
        &mut self,
        bounds: [f64; 4],
        gray: Option<GrayRequest>,
    ) -> Result<Pixels, String> {
        self.grab_region(Target::monitor(bounds), gray, |w, h| {
            ((w, h) == (bounds[2] as u32, bounds[3] as u32)).then_some([0, 0, w, h])
        })
    }
    fn grab_region(
        &mut self,
        target: Target,
        gray: Option<GrayRequest>,
        region: impl Fn(u32, u32) -> Option<[u32; 4]>,
    ) -> Result<Pixels, String> {
        if self.session.as_ref().is_none_or(|(t, _)| *t != target) {
            self.clear();
            let existing = {
                let mut registry = registry().lock().unwrap();
                registry.retain(|_, s| s.strong_count() > 0);
                registry.get(&target).and_then(|s| s.upgrade())
            };
            let shared = if let Some(shared) = existing {
                shared
            } else {
                // Build D3D11 + WinRT capture session outside the global registry lock
                // so unrelated window/monitor consumers are never blocked.
                let fresh = Arc::new(Mutex::new(Session::new(target)?));
                let mut registry = registry().lock().unwrap();
                if let Some(winner) = registry.get(&target).and_then(|s| s.upgrade()) {
                    winner
                } else {
                    registry.insert(target, Arc::downgrade(&fresh));
                    CREATED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    fresh
                }
            };
            {
                let mut session = shared.lock().unwrap();
                session
                    .consumers
                    .insert(self.consumer, Duration::from_millis(16));
                session.pace();
            }
            self.session = Some((target, shared));
        }
        let result = self
            .session
            .as_ref()
            .unwrap()
            .1
            .lock()
            .unwrap()
            .grab(gray, region);
        if result.is_err() {
            let mut registry = registry().lock().unwrap();
            // Another subscriber may already have replaced this failed session.
            // Never evict its replacement when our older handle reports failure.
            if registry.get(&target).is_some_and(|registered| {
                std::sync::Weak::ptr_eq(
                    registered,
                    &Arc::downgrade(&self.session.as_ref().unwrap().1),
                )
            }) {
                registry.remove(&target);
            }
            drop(registry);
            self.clear();
        }
        result
    }
}
#[derive(Default)]
struct Latest {
    frame: Option<Direct3D11CaptureFrame>,
    closed: bool,
    sequence: u64,
}
impl Latest {
    fn discard(&mut self) {
        if let Some(frame) = self.frame.take() {
            let _ = frame.Close();
        }
    }
}
struct Session {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    item: GraphicsCaptureItem,
    frame_token: i64,
    closed_token: i64,
    latest: Arc<(Mutex<Latest>, Condvar)>,
    staging: Option<(u32, u32, ID3D11Texture2D)>,
    #[cfg(wgc_gray_shader)]
    gray_reader: gray::Reader,
    cached_color: Option<(u64, [u32; 4], Pixels)>,
    cached_gray: Option<(u64, [u32; 4], GrayRequest, Pixels)>,
    consumers: std::collections::HashMap<u64, Duration>,
}
// D3D11 device is multithread-capable; immediate context access is exclusively
// serialized by the session mutex. WinRT frame pool is free-threaded; callbacks
// touch only Latest. No COM context pointer escapes the session.
unsafe impl Send for Session {}
impl Session {
    fn pace(&self) {
        let interval = self
            .consumers
            .values()
            .min()
            .copied()
            .unwrap_or(Duration::from_millis(100));
        let _ = self
            .session
            .SetMinUpdateInterval(windows::Foundation::TimeSpan {
                Duration: (interval.as_nanos() / 100).min(i64::MAX as u128) as i64,
            });
    }
    fn new(target: Target) -> Result<Self, String> {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| format!("WGC factory: {e}"))?;
        let item: GraphicsCaptureItem = unsafe {
            match target {
                Target::Window(id) => interop
                    .CreateForWindow(HWND(id as usize as *mut _))
                    .map_err(|e| format!("WGC CreateForWindow({id:#x}): {e}"))?,
                Target::Monitor(id) => interop
                    .CreateForMonitor(HMONITOR(id as *mut _))
                    .map_err(|e| format!("WGC CreateForMonitor({id:#x}): {e}"))?,
            }
        };
        let (mut device, mut context) = (None, None);
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|e| format!("WGC D3D11CreateDevice: {e}"))?;
        }
        let device = device.unwrap();
        let context = context.unwrap();
        let dxgi: IDXGIDevice = device.cast().map_err(|e| format!("WGC dxgi cast: {e}"))?;
        let runtime_device: IDirect3DDevice = unsafe {
            CreateDirect3D11DeviceFromDXGIDevice(&dxgi)
                .map_err(|e| format!("WGC CreateDirect3D11DeviceFromDXGIDevice: {e}"))?
        }
        .cast()
        .map_err(|e| format!("WGC IDirect3DDevice cast: {e}"))?;
        let size = item.Size().map_err(|e| format!("WGC item.Size: {e}"))?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &runtime_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            3,
            size,
        )
        .map_err(|e| {
            format!(
                "WGC CreateFreeThreaded({}x{}): {e}",
                size.Width, size.Height
            )
        })?;
        let runtime_device = windows::core::AgileReference::new(&runtime_device)
            .map_err(|e| format!("WGC AgileReference: {e}"))?;
        let session = pool
            .CreateCaptureSession(&item)
            .map_err(|e| format!("WGC CreateCaptureSession: {e}"))?;
        let latest = Arc::new((Mutex::new(Latest::default()), Condvar::new()));
        // Construct the owner before registering callbacks so failures clean up.
        let mut this = Self {
            device,
            context,
            pool,
            session,
            item,
            frame_token: 0,
            closed_token: 0,
            latest: latest.clone(),
            staging: None,
            #[cfg(wgc_gray_shader)]
            gray_reader: gray::Reader::default(),
            cached_color: None,
            cached_gray: None,
            consumers: Default::default(),
        };
        let frame_size = Mutex::new(size);
        this.frame_token = this
            .pool
            .FrameArrived(
                &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new({
                    let latest = latest.clone();
                    move |pool, _| {
                        let Some(pool) = pool.as_ref() else {
                            return Ok(());
                        };
                        let (lock, wake) = &*latest;
                        let mut state = lock.lock().unwrap();
                        if state.closed {
                            return Ok(());
                        }
                        let result = (|| -> windows::core::Result<()> {
                            let frame = pool.TryGetNextFrame()?;
                            let size = frame.ContentSize()?;
                            let mut previous_size = frame_size.lock().unwrap();
                            state.discard();
                            if size != *previous_size {
                                let _ = frame.Close();
                                // Release all outstanding frames before recreating the pool.
                                if size.Width > 0 && size.Height > 0 {
                                    pool.Recreate(
                                        &runtime_device.resolve()?,
                                        DirectXPixelFormat::B8G8R8A8UIntNormalized,
                                        3,
                                        size,
                                    )?;
                                    *previous_size = size;
                                }
                            } else {
                                state.sequence += 1;
                                state.frame = Some(frame);
                            }
                            Ok(())
                        })();
                        if result.is_err() {
                            state.closed = true;
                            state.discard();
                        }
                        wake.notify_all();
                        Ok(())
                    }
                }),
            )
            .map_err(|e| format!("WGC FrameArrived: {e}"))?;
        this.closed_token = this
            .item
            .Closed(
                &TypedEventHandler::<GraphicsCaptureItem, IInspectable>::new(move |_, _| {
                    let (lock, wake) = &*latest;
                    let mut state = lock.lock().unwrap();
                    state.closed = true;
                    state.discard();
                    wake.notify_all();
                    Ok(())
                }),
            )
            .map_err(|e| format!("WGC Closed: {e}"))?;
        let _ = this.session.SetIsBorderRequired(false);
        let _ = this.session.SetIsCursorCaptureEnabled(false);
        this.session
            .StartCapture()
            .map_err(|e| format!("WGC StartCapture: {e}"))?;
        Ok(this)
    }
    fn grab(
        &mut self,
        gray: Option<GrayRequest>,
        region: impl Fn(u32, u32) -> Option<[u32; 4]>,
    ) -> Result<Pixels, String> {
        let (lock, wake) = &*self.latest;
        let locate = |frame: &Direct3D11CaptureFrame| {
            let size = frame.ContentSize().ok()?;
            region(size.Width as u32, size.Height as u32)
        };
        let (mut state, _) = wake
            .wait_timeout_while(lock.lock().unwrap(), Duration::from_secs(2), |s| {
                !s.closed && s.frame.as_ref().and_then(locate).is_none()
            })
            .unwrap();
        if state.closed {
            return Err("Windows Graphics Capture target closed".into());
        }
        let Some(frame_ref) = state.frame.as_ref() else {
            return Err("Timed out waiting for a WGC frame".into());
        };
        let region = locate(frame_ref).ok_or("WGC target geometry changed during capture")?;
        let sequence = state.sequence;
        match gray {
            None => {
                if let Some((seq, cached_region, image)) = &self.cached_color {
                    if *seq == sequence && *cached_region == region {
                        REUSED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        return Ok(image.clone());
                    }
                }
            }
            Some(req) => {
                if let Some((seq, cached_region, cached_req, image)) = &self.cached_gray {
                    if *seq == sequence && *cached_region == region && *cached_req == req {
                        REUSED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        return Ok(image.clone());
                    }
                }
            }
        }
        // Take exclusive ownership of the WinRT frame and drop the callback lock
        // before running D3D11 staging copy/Map/pixel conversion so FrameArrived
        // never stalls behind CPU readback.
        let frame = state.frame.take().unwrap();
        drop(state);
        let mut read = || -> windows::core::Result<Pixels> {
            let [x, y, width, height] = region;
            let source: ID3D11Texture2D = unsafe {
                frame
                    .Surface()?
                    .cast::<IDirect3DDxgiInterfaceAccess>()?
                    .GetInterface()?
            };
            // A displaced cached plane can be recycled only if every scan
            // (including a pending second pass) has released its reference.
            let gray_target = if let Some(request) = gray {
                let mut image = self
                    .cached_gray
                    .take()
                    .and_then(|(_, _, _, image)| Arc::into_inner(image))
                    .map(DynamicImage::into_luma8)
                    .filter(|img| img.dimensions() == (width, height))
                    .unwrap_or_else(|| GrayImage::new(width, height));
                #[cfg(wgc_gray_shader)]
                if self.gray_reader.read(
                    &self.device,
                    &self.context,
                    &source,
                    region,
                    request,
                    &mut image,
                ) {
                    if self
                        .cached_color
                        .as_ref()
                        .is_some_and(|(seq, ..)| *seq != sequence)
                    {
                        self.cached_color = None;
                    }
                    GPU_GRAY_READS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return Ok(Arc::new(image.into()));
                }
                Some((request, image))
            } else {
                if self
                    .cached_gray
                    .as_ref()
                    .is_some_and(|(seq, ..)| *seq != sequence)
                {
                    self.cached_gray = None;
                }
                None
            };
            if self
                .staging
                .as_ref()
                .is_none_or(|(w, h, _)| (*w, *h) != (width, height))
            {
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                unsafe {
                    source.GetDesc(&mut desc);
                }
                desc.Width = width;
                desc.Height = height;
                desc.Usage = D3D11_USAGE_STAGING;
                desc.BindFlags = 0;
                desc.MiscFlags = 0;
                desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                let mut staging = None;
                unsafe {
                    self.device
                        .CreateTexture2D(&desc, None, Some(&mut staging))?;
                }
                self.staging = Some((width, height, staging.unwrap()));
            }
            let staging = &self.staging.as_ref().unwrap().2;
            let region = D3D11_BOX {
                left: x,
                top: y,
                front: 0,
                right: x + width,
                bottom: y + height,
                back: 1,
            };
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            let reuse_color = gray.is_none()
                || self
                    .cached_color
                    .as_ref()
                    .is_some_and(|(seq, ..)| *seq != sequence);
            let mut image = self
                .cached_color
                .take_if(|_| reuse_color)
                .and_then(|(_, _, image)| Arc::into_inner(image))
                .map(DynamicImage::into_rgba8)
                .filter(|img| img.dimensions() == (width, height))
                .unwrap_or_else(|| RgbaImage::new(width, height));
            unsafe {
                self.context
                    .CopySubresourceRegion(staging, 0, 0, 0, 0, &source, 0, Some(&region));
                self.context
                    .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
                for (y, row) in image
                    .as_mut()
                    .chunks_exact_mut(width as usize * 4)
                    .enumerate()
                {
                    let source = std::slice::from_raw_parts(
                        (mapped.pData as *const u8).add(y * mapped.RowPitch as usize),
                        row.len(),
                    );
                    for (rgba, &[b, g, r, a]) in row
                        .as_chunks_mut::<4>()
                        .0
                        .iter_mut()
                        .zip(source.as_chunks::<4>().0)
                    {
                        *rgba = [r, g, b, a];
                    }
                }
                self.context.Unmap(staging, 0);
            }
            Ok(Arc::new(match gray_target {
                Some((request, plane)) => request.cpu(image, plane).into(),
                None => image.into(),
            }))
        };
        let result = read();
        // Return the frame if no newer frame arrived and session is still open;
        // otherwise close our taken frame safely outside the callback.
        {
            let mut state = lock.lock().unwrap();
            if !state.closed && state.frame.is_none() && state.sequence == sequence {
                state.frame = Some(frame);
            } else {
                drop(state);
                let _ = frame.Close();
            }
        }
        let image = result.map_err(|e| format!("WGC readback failed: {e}"))?;
        READBACKS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Some(request) = gray {
            self.cached_gray = Some((sequence, region, request, image.clone()));
        } else {
            self.cached_color = Some((sequence, region, image.clone()));
        }
        Ok(image)
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        {
            let mut state = self.latest.0.lock().unwrap();
            state.closed = true;
            state.discard();
            self.latest.1.notify_all();
        }
        // Never hold the callback mutex while closing the WinRT objects.
        if self.frame_token != 0 {
            let _ = self.pool.RemoveFrameArrived(self.frame_token);
        }
        if self.closed_token != 0 {
            let _ = self.item.RemoveClosed(self.closed_token);
        }
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_fallback_matches_each_sources_alpha_convention_and_keeps_color() {
        let source =
            RgbaImage::from_raw(3, 1, vec![17, 63, 104, 128, 0, 0, 0, 0, 50, 12, 90, 255]).unwrap();
        let original = source.clone();
        for mode in [GrayMode::Bt601, GrayMode::Grayscale] {
            for straight in [false, true] {
                let output = GrayImage::new(3, 1);
                let ptr = output.as_raw().as_ptr();
                let gray = GrayRequest { mode, straight }.cpu(source.clone(), output);
                assert_eq!(gray.as_raw().as_ptr(), ptr);
                let mut reference = original.clone();
                if straight {
                    reference.put_pixel(0, 0, image::Rgba([34, 126, 207, 128]));
                }
                assert_eq!(*gray.as_raw(), mode.convert(reference.as_raw()));
                assert_eq!(source, original);
            }
        }
    }
}
