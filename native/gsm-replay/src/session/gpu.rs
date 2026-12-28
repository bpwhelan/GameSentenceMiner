//! Windows WGC → D3D11 canvas → NVENC (AV1 preferred, H.264 automatic fallback).
//! Compressed packets go directly into the in-memory `VideoRing` with zero disk
//! writes during normal sessions.
use super::*;
use crate::replay::tick_pts;
use crate::ring::{VideoFormat, VideoRing};
use crate::ts_mux::TsMuxer;
use gsm_window_geometry::WindowGeometry;
use kimochi_capture::{FrameInfo, Rect};
use std::ffi::{c_char, c_void, CStr};
use std::ptr::NonNull;
use windows::Win32::Foundation::HWND;

const CODEC_AUTO: i32 = 0;
const CODEC_AV1: i32 = 1;
const CODEC_H264: i32 = 2;

extern "C" {
    fn gsm_gpu_error() -> *const c_char;
    fn gsm_gpu_open(
        w: u32,
        h: u32,
        fps: u32,
        cq: u32,
        codec_mode: i32,
        selected_codec: *mut i32,
        out: *mut *mut c_void,
    ) -> i32;
    fn gsm_gpu_drop(handle: *mut c_void);
    fn gsm_gpu_poll(
        handle: *mut c_void,
        hwnd: usize,
        w: *mut u32,
        h: *mut u32,
        changed: *mut i32,
    ) -> i32;
    fn gsm_gpu_draw(handle: *mut c_void, rect: *const u32);
    fn gsm_gpu_read(
        handle: *mut c_void,
        rect: *const u32,
        gray: u32,
        data: *mut *const u8,
        stride: *mut u32,
    ) -> i32;
    fn gsm_gpu_unmap(handle: *mut c_void);
    fn gsm_gpu_black(handle: *mut c_void);
    fn gsm_gpu_packet(
        handle: *mut c_void,
        tick: u64,
        key: i32,
        data: *mut *const u8,
        len: *mut usize,
    ) -> i32;
}

fn checked(code: i32) -> Result<()> {
    if code == 0 {
        return Ok(());
    }
    let detail = unsafe { CStr::from_ptr(gsm_gpu_error()) }.to_string_lossy();
    Err(error("gpu_recorder", detail))
}

fn configured_codec_mode() -> i32 {
    match std::env::var("GSM_REPLAY_GPU_CODEC")
        .ok()
        .as_deref()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("av1") => CODEC_AV1,
        Some("h264") => CODEC_H264,
        _ => CODEC_AUTO,
    }
}

struct Native(NonNull<c_void>);
// The free-threaded frame pool and D3D device move from startup to one writer
// thread. All calls, including destruction, require exclusive ownership.
unsafe impl Send for Native {}
impl Drop for Native {
    fn drop(&mut self) {
        unsafe { gsm_gpu_drop(self.0.as_ptr()) }
    }
}

pub(super) struct Writer {
    native: Native,
    ring: Arc<VideoRing>,
    fps: u32,
    is_av1: bool,
    ts_mux: TsMuxer,
    game: CaptureRequest,
    geometry: Option<(usize, [u32; 4])>,
    client: [i32; 4],
    crop: [u32; 4],
    source_id: String,
    snapshots: std::sync::mpsc::Receiver<SnapshotRequest>,
    pending_change: bool,
    gray_failed: bool,
    failing_since: Option<Instant>,
    retry_presentation: Option<(String, Instant)>,
}

impl Writer {
    pub fn start(
        options: &SessionOptions,
        width: u32,
        height: u32,
        snapshots: std::sync::mpsc::Receiver<SnapshotRequest>,
    ) -> Result<(Self, video::VideoEncoder, Arc<VideoRing>)> {
        let mut ptr = std::ptr::null_mut();
        let mut selected_codec = 0i32;
        let codec_mode = configured_codec_mode();
        unsafe {
            checked(gsm_gpu_open(
                width,
                height,
                options.fps,
                options.crf,
                codec_mode,
                &mut selected_codec,
                &mut ptr,
            ))?;
        }
        let native =
            Native(NonNull::new(ptr).ok_or_else(|| error("gpu_recorder", "Missing GPU device"))?);
        let (encoder, is_av1, format) = match selected_codec {
            CODEC_AV1 => {
                let mut header = video_header(width, height, 90_000)?;
                header[8..12].copy_from_slice(b"AV01");
                (
                    video::VideoEncoder("av1_nvenc"),
                    true,
                    VideoFormat::Ivf { header },
                )
            }
            CODEC_H264 => (video::VideoEncoder("h264_nvenc"), false, VideoFormat::MpegTs),
            other => {
                return Err(error(
                    "gpu_recorder",
                    format!("Unknown GPU codec selection: {other}"),
                ));
            }
        };
        let ring = Arc::new(VideoRing::new(
            format,
            options.replay_seconds,
            options.directory.clone(),
        ));
        let mut writer = Self {
            native,
            ring: Arc::clone(&ring),
            fps: options.fps,
            is_av1,
            ts_mux: TsMuxer::default(),
            game: CaptureRequest {
                source_id: options.source_id.clone(),
                crop: options.crop,
            },
            geometry: None,
            client: [0; 4],
            crop: [0; 4],
            source_id: options.source_id.clone(),
            snapshots,
            pending_change: false,
            gray_failed: false,
            failing_since: None,
            retry_presentation: None,
        };
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            match writer.capture(options.presentation.as_ref()) {
                Ok(true) => break,
                Err(e) if e.code != "gpu_pending" => return Err(e),
                _ => {}
            }
            if Instant::now() >= deadline {
                return Err(error("gpu_recorder", "No initial WGC texture"));
            }
            thread::sleep(Duration::from_millis(5));
        }
        // An actual encoded picture proves capture, scaling, the driver and the
        // output format work before committing to this route.
        writer.packet(0)?;
        Ok((writer, encoder, ring))
    }

    fn capture(&mut self, presentation: Option<&CaptureRequest>) -> Result<bool> {
        if let Some(p) = presentation.filter(|p| {
            crate::presentation_matches(&self.game.source_id, &p.source_id)
                && !self.retry_presentation.as_ref().is_some_and(|(id, at)| {
                    id == &p.source_id && at.elapsed() < Duration::from_secs(1)
                })
        }) {
            if let Ok(changed) = kimochi_capture::recording_hwnd(&p.source_id)
                .and_then(|hwnd| self.surface(hwnd, p.crop))
            {
                if changed && self.source_id != p.source_id {
                    self.source_id.clone_from(&p.source_id);
                }
                self.retry_presentation = None;
                return Ok(changed);
            }
            self.retry_presentation = Some((p.source_id.clone(), Instant::now()));
        }
        let changed = self.surface(
            kimochi_capture::recording_hwnd(&self.game.source_id)?,
            self.game.crop,
        )?;
        if changed && self.source_id != self.game.source_id {
            self.source_id.clone_from(&self.game.source_id);
        }
        Ok(changed)
    }

    fn surface(&mut self, hwnd: usize, crop: Option<Crop>) -> Result<bool> {
        let (mut w, mut h, mut changed) = (0, 0, 0);
        unsafe {
            checked(gsm_gpu_poll(
                self.native.0.as_ptr(),
                hwnd,
                &mut w,
                &mut h,
                &mut changed,
            ))?;
        }
        if w == 0 || h == 0 {
            self.geometry = None;
            return Err(error("gpu_pending", "Waiting for the window texture"));
        }
        let geometry =
            WindowGeometry::read(HWND(hwnd as *mut _)).map_err(|e| error("capture", e))?;
        let Some([x, y, width, height]) = geometry.client_region(w, h) else {
            // The WGC pool can lag one resize behind physical client geometry.
            self.geometry = None;
            return Err(error("gpu_pending", "Waiting for resized window geometry"));
        };
        let [dx, dy, cw, ch] = crop_rect(crop, width, height)?;
        let rect = [x + dx, y + dy, cw, ch];
        self.client = [
            geometry.client.left,
            geometry.client.top,
            width as i32,
            height as i32,
        ];
        self.crop = [dx, dy, cw, ch];
        if changed == 0 && self.geometry == Some((hwnd, rect)) {
            return Ok(false);
        }
        unsafe {
            gsm_gpu_draw(self.native.0.as_ptr(), rect.as_ptr());
        }
        self.geometry = Some((hwnd, rect));
        Ok(true)
    }

    fn snapshot(
        &mut self,
        state: &Shared,
        uncropped: bool,
        gray: Option<GrayMode>,
    ) -> Result<Snapshot> {
        let [x, y, w, h] = self.client;
        let crop = if uncropped {
            [0, 0, w as u32, h as u32]
        } else {
            self.crop
        };
        let [_, _, width, height] = crop;
        let start = Instant::now();
        let (pixels, visible) = if let Some((_, mut rect)) = self.geometry {
            if uncropped {
                rect = [
                    rect[0] - self.crop[0],
                    rect[1] - self.crop[1],
                    width,
                    height,
                ];
            }
            // A Magpie presentation is not the source requested by OCR.
            if let Some(mode) =
                gray.filter(|_| !self.gray_failed && self.source_id == self.game.source_id)
            {
                match self.read_pixels(rect, Some(mode)) {
                    Ok(pixels) => {
                        return Ok(Snapshot::Gray {
                            width,
                            height,
                            pixels,
                        })
                    }
                    Err(e) => {
                        self.gray_failed = true;
                        eprintln!("GPU Gray8 unavailable, using CPU conversion: {}", e.message);
                    }
                }
            }
            (self.read_pixels(rect, None)?, true)
        } else if lock(&state.latest).signal != VideoSignal::Visible {
            (
                vec![[0, 0, 0, 255]; width as usize * height as usize].into_flattened(),
                false,
            )
        } else {
            return Err(error("capture", "Window geometry is changing"));
        };
        let info = FrameInfo {
            source_id: self.source_id.clone(),
            width,
            height,
            stride: width as usize * 4,
            full_width: w as u32,
            full_height: h as u32,
            crop_pixels: crop,
            scale_factor: 1.,
            source_bounds: visible.then_some(Rect {
                x: x.into(),
                y: y.into(),
                width: w.into(),
                height: h.into(),
            }),
            pixel_format: "RGBA8 straight alpha, top-left rows",
            color_space: "Display native (SDR; no embedded ICC profile)",
            resolve_ms: 0.,
            acquisition_ms: 0.,
            pixels_ms: start.elapsed().as_secs_f64() * 1000.,
            total_ms: start.elapsed().as_secs_f64() * 1000.,
        };
        Ok(Snapshot::Color(Arc::new(Frame { info, pixels })))
    }

    fn read_pixels(&self, rect: [u32; 4], gray: Option<GrayMode>) -> Result<Vec<u8>> {
        let [_, _, width, height] = rect;
        let (mut data, mut stride) = (std::ptr::null(), 0);
        let native = self.native.0.as_ptr();
        let format = gray.map_or(0, GrayMode::shader_id);
        unsafe {
            checked(gsm_gpu_read(
                native,
                rect.as_ptr(),
                format,
                &mut data,
                &mut stride,
            ))?;
        }
        struct Mapping(*mut c_void);
        impl Drop for Mapping {
            fn drop(&mut self) {
                unsafe {
                    gsm_gpu_unmap(self.0);
                }
            }
        }
        let mapping = Mapping(native);
        let row_bytes = if gray.is_some() { width } else { width * 4 };
        if data.is_null() || stride < row_bytes {
            return Err(error("capture", "Invalid GPU readback pitch"));
        }
        let len = (height - 1) as usize * stride as usize + row_bytes as usize;
        let bytes = unsafe { std::slice::from_raw_parts(data, len) };
        if gray.is_some() {
            if stride == row_bytes {
                return Ok(bytes.to_vec());
            }
            let mut pixels = Vec::with_capacity(width as usize * height as usize);
            for row in bytes.chunks(stride as usize) {
                pixels.extend_from_slice(&row[..width as usize]);
            }
            return Ok(pixels);
        }
        let mut pixels = kimochi_capture::pixels::bgra_crop_to_rgba(
            bytes,
            stride as usize,
            [0, 0, width, height],
        );
        drop(mapping);
        kimochi_capture::pixels::unpremultiply(&mut pixels);
        Ok(pixels)
    }

    fn refresh(&mut self, state: &Shared) -> Result<bool> {
        let presentation = lock(&state.presentation).clone();
        let changed = match self.capture(presentation.as_deref()) {
            Ok(changed) => {
                self.failing_since = None;
                if changed {
                    lock(&state.latest).signal = VideoSignal::Visible;
                }
                changed
            }
            Err(e) if matches!(e.code, kimochi_capture::WINDOW_HIDDEN | "stale_source") => {
                self.failing_since = None;
                let mut latest = lock(&state.latest);
                let changed = latest.signal == VideoSignal::Visible;
                latest.blank(if e.code == "stale_source" {
                    VideoSignal::Lost
                } else {
                    VideoSignal::Hidden
                });
                if changed {
                    unsafe {
                        gsm_gpu_black(self.native.0.as_ptr());
                    }
                    self.geometry = None;
                }
                changed
            }
            Err(e) => {
                if self
                    .failing_since
                    .get_or_insert_with(Instant::now)
                    .elapsed()
                    > Duration::from_secs(3)
                {
                    return Err(e);
                }
                false
            }
        };
        Ok(changed)
    }

    /// Wake for snapshots between encoder deadlines. The same thread owns
    /// D3D11 throughout. Poll the latest texture so OCR does not see a stale
    /// frame, and preserve any update for the next scheduled video packet.
    pub fn wait_until(&mut self, state: &Shared, deadline: Instant) -> Result<()> {
        while !state.stop.load(Ordering::Acquire) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let Ok(request) = self.snapshots.recv_timeout(remaining) else {
                break;
            };
            self.pending_change |= self.refresh(state)?;
            let _ = request
                .reply
                .send(self.snapshot(state, request.uncropped, request.gray));
        }
        Ok(())
    }

    pub fn tick(&mut self, state: &Shared, tick: u64, required: bool) -> Result<bool> {
        let changed = self.refresh(state)? | std::mem::take(&mut self.pending_change);
        // A busy encoder may have had no time between successive deadlines.
        if let Ok(request) = self.snapshots.try_recv() {
            let _ = request
                .reply
                .send(self.snapshot(state, request.uncropped, request.gray));
        }
        if required || changed {
            self.packet(tick)?;
            return Ok(true);
        }
        // Advance the ring's confirmed clock so live saves complete immediately
        // without forcing extra pictures during idle scenes.
        self.ring.confirm_through(tick_pts(tick + 1, self.fps));
        Ok(false)
    }

    pub fn packet(&mut self, tick: u64) -> Result<()> {
        let key = tick.is_multiple_of(u64::from(self.fps) * 2);
        let (mut data, mut len) = (std::ptr::null(), 0);
        let payload = unsafe {
            checked(gsm_gpu_packet(
                self.native.0.as_ptr(),
                tick,
                i32::from(key),
                &mut data,
                &mut len,
            ))?;
            // Owned by Native until its next encode call.
            let raw = std::slice::from_raw_parts(data, len);
            if self.is_av1 {
                raw.to_vec()
            } else {
                self.ts_mux.packetize(tick_pts(tick, self.fps), key, raw)
            }
        };
        let pts = tick_pts(tick, self.fps);
        let time_sec = tick as f64 / f64::from(self.fps);
        self.ring.push_frame(
            pts,
            time_sec,
            key,
            payload,
            Some(tick_pts(tick + 1, self.fps)),
        )
    }

    pub fn finish(&mut self, end: u64) -> Result<()> {
        self.ring.close(end as f64 / f64::from(self.fps));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_ring_keeps_global_packet_times_and_supports_both_av1_and_h264_ts() {
        let dir = tempfile::tempdir().unwrap();
        let mut header = video_header(2560, 1440, 90_000).unwrap();
        header[8..12].copy_from_slice(b"AV01");
        let ring = VideoRing::new(VideoFormat::Ivf { header }, 2, dir.path().into());
        for tick in [0u64, 57, 58, 74] {
            let key = tick.is_multiple_of(58);
            ring.push_frame(
                tick_pts(tick, 29),
                tick as f64 / 29.0,
                key,
                vec![tick as u8],
                Some(tick_pts(tick + 1, 29)),
            )
            .unwrap();
        }
        assert!(!ring.has_spilled());
        let closed = ring.closed_gops_after(None).unwrap();
        assert_eq!(closed.len(), 1);
        assert_eq!((closed[0].start, closed[0].end), (0.0, 2.0));

        let snap = ring
            .snapshot(
                75.0 / 29.0,
                tick_pts(75, 29),
                75.0 / 29.0 - 2.0,
                Instant::now() + Duration::from_secs(1),
                || Ok(()),
            )
            .unwrap();
        let out = dir.path().join("tail.ivf");
        snap.write_range(0..snap.gops.len(), &out).unwrap();
        let bytes = fs::read(&out).unwrap();
        assert_eq!(&bytes[8..12], b"AV01");
        assert_eq!(
            u64::from_le_bytes(bytes[36..44].try_into().unwrap()),
            180_000
        );
        assert_eq!(
            u64::from_le_bytes(bytes[49..57].try_into().unwrap()),
            (74 * 90_000 + 14) / 29
        );
        ring.close(75.0 / 29.0);
        let closed = ring.closed_gops_after(None).unwrap();
        assert_eq!(closed.len(), 2);
        assert!((closed[1].end - 75.0 / 29.0).abs() < 1e-8);
    }
}
