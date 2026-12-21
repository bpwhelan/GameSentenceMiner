//! Windows target-process audio only. No endpoint or desktop fallback exists.
//! Process loopback includes the selected process and its descendants.
use super::{mono_frame, now_ms, Backend, Feed, Health, SampleFormat};
use crate::{CaptureError, Result};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;
use windows::core::{implement, Interface, Ref, HRESULT};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, IAgileObject, IAgileObject_Impl, BLOB,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;

/// The shared-mode buffer WASAPI keeps for us: 200 ms, drained every 20 ms.
const BUFFER_100NS: i64 = 2_000_000;
const POLL_MS: u32 = 20;
const WAVE_FORMAT_PCM: u16 = 1;

pub(super) struct Stream {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    source: String,
    excludes: bool,
}

impl Backend for Stream {
    fn source(&self) -> String {
        self.source.clone()
    }
    fn excludes_own_audio(&self) -> bool {
        self.excludes
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn native(e: windows::core::Error) -> CaptureError {
    if e.code() == AUDCLNT_E_DEVICE_INVALIDATED {
        return CaptureError::new("unavailable", "The sound output device went away.");
    }
    CaptureError::new("native", format!("WASAPI: {} ({:#010x})", e.message(), e.code().0 as u32))
}

pub(super) fn start(target_pid: u32, feed: Feed, health: Arc<Health>) -> Result<Stream> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(String, bool)>>();
    let stop = Arc::new(AtomicBool::new(false));
    let thread = {
        let stop = stop.clone();
        std::thread::Builder::new()
            .name("gsm-target-audio".into())
            .spawn(move || run(target_pid, feed, health, stop, ready_tx))
            .map_err(|e| CaptureError::new("native", e))?
    };
    match ready_rx.recv() {
        Ok(Ok((source, excludes))) => Ok(Stream { stop, thread: Some(thread), source, excludes }),
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => Err(CaptureError::new("native", "The audio thread stopped before it started.")),
    }
}

fn run(target_pid: u32, mut feed: Feed, health: Arc<Health>, stop: Arc<AtomicBool>, ready: mpsc::Sender<Result<(String, bool)>>) {
    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
    match unsafe { open_process_loopback(target_pid) } {
        Ok(capture) => {
            let _ = ready.send(Ok((capture.source.clone(), capture.excludes)));
            if let Err(e) = capture.pump(&mut feed, &health, &stop) {
                health.end(e.message);
            }
            capture.close();
        }
        Err(e) => {
            let _ = ready.send(Err(e));
        }
    }
    if initialized {
        unsafe { CoUninitialize() };
    }
}

/// An initialised, started capture client.
struct Opened {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: HANDLE,
    format: SampleFormat,
    channels: usize,
    rate: u32,
    source: String,
    excludes: bool,
}

/// Signals when `ActivateAudioInterfaceAsync` has finished. Agile: it is called on a worker
/// thread of the audio service's choosing.
#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct Activation(Arc<(Mutex<bool>, Condvar)>);

impl IActivateAudioInterfaceCompletionHandler_Impl for Activation_Impl {
    fn ActivateCompleted(&self, _operation: Ref<IActivateAudioInterfaceAsyncOperation>) -> windows::core::Result<()> {
        let (done, signal) = &*self.0;
        *done.lock().unwrap_or_else(|p| p.into_inner()) = true;
        signal.notify_all();
        Ok(())
    }
}

impl IAgileObject_Impl for Activation_Impl {}

unsafe fn open_process_loopback(target_pid: u32) -> Result<Opened> {
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target_pid,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    };
    // A PROPVARIANT holding the parameters as a blob. It borrows `params` and owns nothing, so it
    // must never be cleared: `PROPVARIANT`'s Drop would PropVariantClear it and free `params`.
    let mut blob = std::mem::ManuallyDrop::new(PROPVARIANT::default());
    {
        let inner = &mut *blob.Anonymous.Anonymous;
        inner.vt = VT_BLOB;
        inner.Anonymous.blob = BLOB {
            cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            pBlobData: &mut params as *mut _ as *mut u8,
        };
    }
    let done = Arc::new((Mutex::new(false), Condvar::new()));
    let handler: IActivateAudioInterfaceCompletionHandler = Activation(done.clone()).into();
    let operation =
        ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*blob), &handler)
            .map_err(native)?;
    {
        let (finished, signal) = &*done;
        let guard = finished.lock().unwrap_or_else(|p| p.into_inner());
        let (guard, _) = signal
            .wait_timeout_while(guard, Duration::from_secs(5), |finished| !*finished)
            .unwrap_or_else(|p| p.into_inner());
        if !*guard {
            return Err(CaptureError::new("native", "Process loopback did not start in time."));
        }
    }
    let mut result = HRESULT(0);
    let mut activated = None;
    operation.GetActivateResult(&mut result, &mut activated).map_err(native)?;
    result.ok().map_err(native)?;
    let client: IAudioClient = activated
        .ok_or_else(|| CaptureError::new("native", "Process loopback gave no audio client."))?
        .cast()
        .map_err(native)?;
    let (rate, channels, bits) = (48_000u32, 2u16, 16u16);
    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM,
        nChannels: channels,
        nSamplesPerSec: rate,
        wBitsPerSample: bits,
        nBlockAlign: channels * bits / 8,
        nAvgBytesPerSec: rate * (channels * bits / 8) as u32,
        cbSize: 0,
    };
    client
        .Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK
                | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            BUFFER_100NS,
            0,
            &format,
            None,
        )
        .map_err(native)?;
    started(client, SampleFormat::I16, channels as usize, rate, format!("Process {target_pid} and its children"), true)
}

unsafe fn started(
    client: IAudioClient,
    format: SampleFormat,
    channels: usize,
    rate: u32,
    source: String,
    excludes: bool,
) -> Result<Opened> {
    let event = CreateEventW(None, false, false, None).map_err(native)?;
    let opened = (|| {
        client.SetEventHandle(event).map_err(native)?;
        let capture: IAudioCaptureClient = client.GetService().map_err(native)?;
        client.Start().map_err(native)?;
        Ok(capture)
    })();
    match opened {
        Ok(capture) => Ok(Opened { client, capture, event, format, channels, rate, source, excludes }),
        Err(e) => {
            let _ = CloseHandle(event);
            Err(e)
        }
    }
}

impl Opened {
    fn pump(&self, feed: &mut Feed, health: &Health, stop: &AtomicBool) -> Result<()> {
        let mut frequency = 0i64;
        unsafe { QueryPerformanceFrequency(&mut frequency) }.map_err(native)?;
        let block = self.channels * self.format.bytes();
        feed.begin(now_ms(), self.rate);
        while !stop.load(Ordering::SeqCst) {
            unsafe { WaitForSingleObject(self.event, POLL_MS) };
            loop {
                let pending = unsafe { self.capture.GetNextPacketSize() }.map_err(native)?;
                if pending == 0 {
                    break;
                }
                let (mut data, mut frames, mut flags, mut qpc) = (std::ptr::null_mut(), 0u32, 0u32, 0u64);
                unsafe { self.capture.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut qpc)) }.map_err(native)?;
                let timestamp_error = flags & (AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32) != 0;
                let wall = stamp(if timestamp_error { 0 } else { qpc }, frames, self.rate, frequency);
                let silent = flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null();
                let bytes: &[u8] = if silent { &[] } else { unsafe { std::slice::from_raw_parts(data, frames as usize * block) } };
                let (channels, format) = (self.channels, self.format);
                let pushed = feed.push(wall, self.rate, frames as usize, |i| if silent { 0.0 } else { mono_frame(bytes, channels, format, i) });
                if !pushed {
                    health.dropped_chunks.fetch_add(1, Ordering::Relaxed);
                }
                unsafe { self.capture.ReleaseBuffer(frames) }.map_err(native)?;
            }
            feed.pad_silence(now_ms());

        }
        Ok(())
    }

    fn close(&self) {
        unsafe {
            let _ = self.client.Stop();
            let _ = CloseHandle(self.event);
        }
    }
}

/// When a buffer's first frame played, from its QPC position (100 ns units), or "it just
/// finished playing" when the position is missing or implausible.
fn stamp(qpc_100ns: u64, frames: u32, rate: u32, frequency: i64) -> f64 {
    let now_wall = now_ms();
    let mut counter = 0i64;
    let _ = unsafe { QueryPerformanceCounter(&mut counter) };
    let now_100ns = counter as f64 * 1e7 / frequency.max(1) as f64;
    let age_ms = (now_100ns - qpc_100ns as f64) / 1e4;
    if qpc_100ns != 0 && (0.0..5_000.0).contains(&age_ms) {
        now_wall - age_ms
    } else {
        now_wall - frames as f64 * 1000.0 / rate.max(1) as f64
    }
}
