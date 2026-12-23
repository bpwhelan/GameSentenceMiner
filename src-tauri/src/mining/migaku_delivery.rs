//! Platform delivery adapter for attaching prepared media files to an open
//! Migaku Card Creator draft without modifying Migaku or activating unrelated
//! windows.
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::sync::watch;

const SUPPORTED_BROWSER_EXES: &[&str] = &[
    "chrome.exe",
    "brave.exe",
    "msedge.exe",
    "vivaldi.exe",
    "opera.exe",
    "opera_gx.exe",
    "chromium.exe",
    "arc.exe",
    "thorium.exe",
    "ungoogled-chromium.exe",
    "centbrowser.exe",
    "helium.exe",
    "comet.exe",
    "dia.exe",
    "firefox.exe",
    "zen.exe",
    "floorp.exe",
    "waterfox.exe",
    "librewolf.exe",
];

const MIGAKU_TITLE_PREFIX: &str = "Migaku | Card Creator";
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_SNAPSHOT_FORMAT_BYTES: usize = 32 * 1024 * 1024;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_SNAPSHOT_TOTAL_BYTES: usize = 64 * 1024 * 1024;
#[cfg_attr(not(windows), allow(dead_code))]
const MIN_DIB_HEADER_BYTES: usize = 40;
#[cfg_attr(not(windows), allow(dead_code))]
const MIN_HDROP_BYTES: usize = 24;
#[cfg_attr(not(windows), allow(dead_code))]
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SnapshotFormatKind {
    UnicodeText,
    Locale,
    Html,
    Rtf,
    Hdrop,
    PreferredDropEffect,
    Dib,
    Png,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ClipboardEntry {
    pub(crate) format: u32,
    pub(crate) bytes: Vec<u8>,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ClipboardSnapshot {
    pub(crate) entries: Vec<ClipboardEntry>,
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn normalize_unicode_text_bytes(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() < 2 {
        return None;
    }
    if let Some(nul_index) = raw.chunks_exact(2).position(|pair| pair == [0, 0]) {
        return Some(raw[..(nul_index + 1) * 2].to_vec());
    }
    let even_len = raw.len() & !1;
    let mut normalized = Vec::with_capacity(even_len + 2);
    normalized.extend_from_slice(&raw[..even_len]);
    normalized.extend_from_slice(&[0, 0]);
    Some(normalized)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn validate_snapshot_entry(
    kind: SnapshotFormatKind,
    raw: &[u8],
    remaining_budget: usize,
) -> Option<Vec<u8>> {
    let limit = remaining_budget.min(MAX_SNAPSHOT_FORMAT_BYTES);
    if raw.is_empty() || limit == 0 {
        return None;
    }
    let bytes = match kind {
        SnapshotFormatKind::UnicodeText => normalize_unicode_text_bytes(raw)?,
        SnapshotFormatKind::Locale | SnapshotFormatKind::PreferredDropEffect => {
            if raw.len() < 4 {
                return None;
            }
            raw[..4].to_vec()
        }
        SnapshotFormatKind::Html | SnapshotFormatKind::Rtf => raw.to_vec(),
        SnapshotFormatKind::Hdrop => {
            if raw.len() < MIN_HDROP_BYTES {
                return None;
            }
            raw.to_vec()
        }
        SnapshotFormatKind::Dib => {
            if raw.len() < MIN_DIB_HEADER_BYTES {
                return None;
            }
            raw.to_vec()
        }
        SnapshotFormatKind::Png => {
            if raw.len() < PNG_SIGNATURE.len() || !raw.starts_with(PNG_SIGNATURE) {
                return None;
            }
            raw.to_vec()
        }
    };
    (bytes.len() <= limit).then_some(bytes)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn should_restore_clipboard(expected_sequence: u32, current_sequence: u32) -> bool {
    expected_sequence != 0 && current_sequence == expected_sequence
}

#[derive(Debug, Clone)]
pub(crate) struct CancelSignal {
    flag: Arc<AtomicBool>,
    tx: Arc<watch::Sender<bool>>,
}

impl CancelSignal {
    pub(crate) fn new() -> Self {
        let (tx, _) = watch::channel(false);
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            tx: Arc::new(tx),
        }
    }

    pub(crate) fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        let _ = self.tx.send(true);
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub(crate) async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let mut rx = self.tx.subscribe();
        while !*rx.borrow_and_update() {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DeliveryOutcome {
    Delivered,
    Cancelled,
    ManualFallback(String),
}

/// Match both popup-mode (`Migaku | Card Creator`) and tabbed browser windows
/// (`Migaku | Card Creator - Google Chrome`, `... - Brave`, etc.).
pub(crate) fn is_migaku_creator_title(title: &str) -> bool {
    let trimmed = title.trim();
    if trimmed == MIGAKU_TITLE_PREFIX {
        return true;
    }
    let Some(rest) = trimmed.strip_prefix(MIGAKU_TITLE_PREFIX) else {
        return false;
    };
    rest.starts_with(" - ") || rest.starts_with(" — ") || rest.starts_with(" – ")
}

pub(crate) fn is_supported_browser_exe(exe_name: &str) -> bool {
    let trimmed = exe_name.trim();
    SUPPORTED_BROWSER_EXES
        .iter()
        .any(|allowed| trimmed.eq_ignore_ascii_case(allowed))
}

pub(crate) fn is_supported_creator_window(title: &str, exe_name: &str) -> bool {
    is_migaku_creator_title(title) && is_supported_browser_exe(exe_name)
}

pub(crate) fn strip_extended_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_owned()
    } else {
        raw.into_owned()
    }
}

/// Build a Win32 `CF_HDROP` payload: 20-byte `DROPFILES` header (`fWide = 1`)
/// followed by a double-NUL-terminated UTF-16LE file list.
pub(crate) fn build_cf_hdrop_bytes(paths: &[PathBuf]) -> Result<Vec<u8>, String> {
    if paths.is_empty() {
        return Err("No media files to place on the clipboard.".into());
    }
    let mut wide = Vec::<u16>::new();
    for path in paths {
        let cleaned = strip_extended_prefix(path);
        if cleaned.is_empty() || cleaned.contains('\0') {
            return Err("Invalid media file path for clipboard delivery.".into());
        }
        wide.extend(cleaned.encode_utf16());
        wide.push(0);
    }
    wide.push(0);

    let mut bytes = Vec::with_capacity(20 + wide.len() * 2);
    bytes.extend_from_slice(&20u32.to_le_bytes()); // pFiles
    bytes.extend_from_slice(&0i32.to_le_bytes()); // pt.x
    bytes.extend_from_slice(&0i32.to_le_bytes()); // pt.y
    bytes.extend_from_slice(&0u32.to_le_bytes()); // fNC
    bytes.extend_from_slice(&1u32.to_le_bytes()); // fWide (UTF-16)
    for unit in wide {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    Ok(bytes)
}

pub(crate) fn deliver_files(
    paths: &[PathBuf],
    cancel: &CancelSignal,
    deadline: Instant,
    on_waiting: impl FnOnce(),
) -> DeliveryOutcome {
    if cancel.is_cancelled() {
        return DeliveryOutcome::Cancelled;
    }
    if paths.is_empty() {
        return DeliveryOutcome::ManualFallback("No files were available to attach.".into());
    }
    #[cfg(windows)]
    {
        windows_impl::deliver_files(paths, cancel, deadline, on_waiting)
    }
    #[cfg(not(windows))]
    {
        let _ = (deadline, on_waiting);
        DeliveryOutcome::ManualFallback(
            "Open the folder to attach files in Migaku Card Creator.".into(),
        )
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::ffi::c_void;
    use windows::{
        core::w,
        Win32::{
            Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND},
            System::{
                DataExchange::{
                    CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
                    IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW,
                    SetClipboardData,
                },
                Memory::{
                    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
                },
            },
            UI::{
                Input::KeyboardAndMouse::{
                    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
                    KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_LBUTTON,
                    VK_LWIN, VK_MENU, VK_RBUTTON, VK_RWIN, VK_SHIFT, VK_V,
                },
                WindowsAndMessaging::{
                    CreateWindowExW, DestroyWindow, GetForegroundWindow, GetWindowTextLengthW,
                    GetWindowTextW, GetWindowThreadProcessId, HWND_MESSAGE, WINDOW_EX_STYLE,
                    WINDOW_STYLE,
                },
            },
        },
    };

    const CF_DIB_FORMAT: u32 = 8;
    const CF_UNICODETEXT_FORMAT: u32 = 13;
    const CF_HDROP_FORMAT: u32 = 15;
    const CF_LOCALE_FORMAT: u32 = 16;
    const CF_DIBV5_FORMAT: u32 = 17;
    const POLL_INTERVAL: Duration = Duration::from_millis(120);
    const SETTLE_DURATION: Duration = Duration::from_millis(650);
    const SETTLE_STEP: Duration = Duration::from_millis(50);
    const POST_PASTE_RESTORE_DELAY: Duration = Duration::from_millis(850);

    struct ClipboardFormats {
        html: u32,
        rtf: u32,
        png: u32,
        preferred_drop_effect: u32,
        exclude_monitor: u32,
        can_include_history: u32,
        can_upload_cloud: u32,
    }

    impl ClipboardFormats {
        fn register() -> Self {
            unsafe {
                Self {
                    html: RegisterClipboardFormatW(w!("HTML Format")),
                    rtf: RegisterClipboardFormatW(w!("Rich Text Format")),
                    png: RegisterClipboardFormatW(w!("PNG")),
                    preferred_drop_effect: RegisterClipboardFormatW(w!("Preferred DropEffect")),
                    exclude_monitor: RegisterClipboardFormatW(w!(
                        "ExcludeClipboardContentFromMonitorProcessing"
                    )),
                    can_include_history: RegisterClipboardFormatW(w!(
                        "CanIncludeInClipboardHistory"
                    )),
                    can_upload_cloud: RegisterClipboardFormatW(w!("CanUploadToCloudClipboard")),
                }
            }
        }
    }

    struct OwnedWindow(HWND);
    impl Drop for OwnedWindow {
        fn drop(&mut self) {
            unsafe {
                let _ = DestroyWindow(self.0);
            }
        }
    }

    struct ClipboardLock;
    impl Drop for ClipboardLock {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn window_title(hwnd: HWND) -> String {
        unsafe {
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return String::new();
            }
            let mut buf = vec![0u16; len as usize + 1];
            let copied = GetWindowTextW(hwnd, &mut buf);
            if copied <= 0 {
                return String::new();
            }
            String::from_utf16_lossy(&buf[..copied as usize])
        }
    }

    fn creator_foreground_hwnd() -> Option<HWND> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.0.is_null() {
            return None;
        }
        let title = window_title(hwnd);
        if !is_migaku_creator_title(&title) {
            return None;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return None;
        }
        let image = crate::obs::process::image_path(pid)?;
        let exe_name = image.file_name()?.to_str()?;
        is_supported_creator_window(&title, exe_name).then_some(hwnd)
    }

    fn any_modifier_or_mouse_down() -> bool {
        const KEYS: &[VIRTUAL_KEY] = &[
            VK_CONTROL,
            VK_SHIFT,
            VK_MENU,
            VK_LWIN,
            VK_RWIN,
            VK_LBUTTON,
            VK_RBUTTON,
        ];
        KEYS.iter()
            .any(|&vk| unsafe { GetAsyncKeyState(vk.0 as i32) } < 0)
    }

    fn sleep_cancellable(duration: Duration, cancel: &CancelSignal) -> bool {
        let until = Instant::now() + duration;
        while Instant::now() < until {
            if cancel.is_cancelled() {
                return false;
            }
            let step = until
                .saturating_duration_since(Instant::now())
                .min(SETTLE_STEP);
            if !step.is_zero() {
                std::thread::sleep(step);
            }
        }
        !cancel.is_cancelled()
    }

    fn open_clipboard_with_retry(
        owner: HWND,
        cancel: &CancelSignal,
    ) -> Result<ClipboardLock, String> {
        for attempt in 0..10 {
            if cancel.is_cancelled() {
                return Err("Cancelled".into());
            }
            if unsafe { OpenClipboard(Some(owner)) }.is_ok() {
                return Ok(ClipboardLock);
            }
            if attempt == 9 {
                return Err("Could not open the Windows clipboard.".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        Err("Could not open the Windows clipboard.".into())
    }

    fn open_clipboard_for_restore(owner: HWND, expected_sequence: u32) -> Option<ClipboardLock> {
        for attempt in 0..15 {
            if !should_restore_clipboard(expected_sequence, unsafe { GetClipboardSequenceNumber() })
            {
                return None;
            }
            if unsafe { OpenClipboard(Some(owner)) }.is_ok() {
                return Some(ClipboardLock);
            }
            if attempt < 14 {
                std::thread::sleep(Duration::from_millis(40));
            }
        }
        None
    }

    fn set_clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
        if format == 0 || bytes.is_empty() {
            return Err("Invalid clipboard format or empty payload.".into());
        }
        let hglobal: HGLOBAL =
            unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len()) }
                .map_err(|e| format!("Could not allocate clipboard buffer: {e}"))?;
        let ptr = unsafe { GlobalLock(hglobal) };
        if ptr.is_null() {
            unsafe {
                let _ = GlobalFree(Some(hglobal));
            }
            return Err("Could not lock clipboard buffer.".into());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
            let _ = GlobalUnlock(hglobal);
        }
        let handle = HANDLE(hglobal.0 as *mut c_void);
        if let Err(err) = unsafe { SetClipboardData(format, Some(handle)) } {
            unsafe {
                let _ = GlobalFree(Some(hglobal));
            }
            return Err(format!("Could not write clipboard format {format}: {err}"));
        }
        // Ownership of `hglobal` now belongs to Windows.
        Ok(())
    }

    fn mark_excluded_from_history(formats: &ClipboardFormats) {
        let zero = 0u32.to_le_bytes();
        let one = 1u32.to_le_bytes();
        if formats.exclude_monitor != 0 {
            let _ = set_clipboard_bytes(formats.exclude_monitor, &one);
        }
        if formats.can_include_history != 0 {
            let _ = set_clipboard_bytes(formats.can_include_history, &zero);
        }
        if formats.can_upload_cloud != 0 {
            let _ = set_clipboard_bytes(formats.can_upload_cloud, &zero);
        }
    }

    fn read_clipboard_format_bytes(format: u32, max_bytes: usize) -> Option<Vec<u8>> {
        if format == 0 || max_bytes == 0 {
            return None;
        }
        if unsafe { IsClipboardFormatAvailable(format) }.is_err() {
            return None;
        }
        let handle = unsafe { GetClipboardData(format) }.ok()?;
        if handle.0.is_null() {
            return None;
        }
        let hglobal = HGLOBAL(handle.0);
        let size = unsafe { GlobalSize(hglobal) };
        if size == 0 || size > max_bytes {
            return None;
        }
        let ptr = unsafe { GlobalLock(hglobal) };
        if ptr.is_null() {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), size) }.to_vec();
        unsafe {
            let _ = GlobalUnlock(hglobal);
        }
        Some(bytes)
    }

    /// Snapshot safe, concrete `HGLOBAL`-backed clipboard formats while the
    /// clipboard lock is held. GDI handle formats (`CF_BITMAP`, `CF_ENHMETAFILE`,
    /// etc.) are intentionally never locked; Windows synthesizes `CF_DIB`/`CF_DIBV5`
    /// automatically when an image is present.
    fn snapshot_clipboard(formats: &ClipboardFormats) -> ClipboardSnapshot {
        let mut entries = Vec::new();
        let mut remaining = MAX_SNAPSHOT_TOTAL_BYTES;

        let mut capture = |format: u32, kind: SnapshotFormatKind| -> bool {
            let limit = remaining.min(MAX_SNAPSHOT_FORMAT_BYTES);
            let Some(raw) = read_clipboard_format_bytes(format, limit) else {
                return false;
            };
            let Some(bytes) = validate_snapshot_entry(kind, &raw, remaining) else {
                return false;
            };
            remaining = remaining.saturating_sub(bytes.len());
            entries.push(ClipboardEntry { format, bytes });
            true
        };

        let has_text = capture(CF_UNICODETEXT_FORMAT, SnapshotFormatKind::UnicodeText);
        if has_text {
            capture(CF_LOCALE_FORMAT, SnapshotFormatKind::Locale);
        }
        capture(formats.html, SnapshotFormatKind::Html);
        capture(formats.rtf, SnapshotFormatKind::Rtf);
        let has_hdrop = capture(CF_HDROP_FORMAT, SnapshotFormatKind::Hdrop);
        if has_hdrop {
            capture(
                formats.preferred_drop_effect,
                SnapshotFormatKind::PreferredDropEffect,
            );
        }
        capture(formats.png, SnapshotFormatKind::Png);
        if !capture(CF_DIBV5_FORMAT, SnapshotFormatKind::Dib) {
            capture(CF_DIB_FORMAT, SnapshotFormatKind::Dib);
        }

        ClipboardSnapshot { entries }
    }

    fn write_snapshot_locked(snapshot: &ClipboardSnapshot, formats: &ClipboardFormats) {
        if unsafe { EmptyClipboard() }.is_err() {
            return;
        }
        let mut restored_any = false;
        for entry in &snapshot.entries {
            if set_clipboard_bytes(entry.format, &entry.bytes).is_ok() {
                restored_any = true;
            }
        }
        // Only attach exclusion metadata when restoring data; leaving only
        // metadata markers on an otherwise empty clipboard would make it non-empty.
        if restored_any {
            mark_excluded_from_history(formats);
        }
    }

    fn restore_clipboard(
        owner: HWND,
        expected_sequence: u32,
        snapshot: &ClipboardSnapshot,
        formats: &ClipboardFormats,
    ) {
        let Some(_lock) = open_clipboard_for_restore(owner, expected_sequence) else {
            return;
        };
        // Re-check sequence number after acquiring the clipboard lock so we
        // never overwrite anything copied concurrently by the user or another app.
        if !should_restore_clipboard(expected_sequence, unsafe { GetClipboardSequenceNumber() }) {
            return;
        }
        write_snapshot_locked(snapshot, formats);
    }

    fn wait_for_paste_consumption(expected_sequence: u32, duration: Duration) {
        let until = Instant::now() + duration;
        while Instant::now() < until {
            if !should_restore_clipboard(expected_sequence, unsafe { GetClipboardSequenceNumber() })
            {
                return;
            }
            let step = until
                .saturating_duration_since(Instant::now())
                .min(SETTLE_STEP);
            if !step.is_zero() {
                std::thread::sleep(step);
            }
        }
    }

    fn send_ctrl_v() -> Result<(), String> {
        let key = |vk: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let inputs = [
            key(VK_CONTROL, KEYBD_EVENT_FLAGS(0)),
            key(VK_V, KEYBD_EVENT_FLAGS(0)),
            key(VK_V, KEYEVENTF_KEYUP),
            key(VK_CONTROL, KEYEVENTF_KEYUP),
        ];
        let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
        if sent as usize != inputs.len() {
            return Err("Windows blocked or dropped the paste input.".into());
        }
        Ok(())
    }

    fn paste_hdrop(
        target_hwnd: HWND,
        paths: &[PathBuf],
        cancel: &CancelSignal,
    ) -> Result<(), String> {
        let payload = build_cf_hdrop_bytes(paths)?;
        let formats = ClipboardFormats::register();
        let owner = OwnedWindow(
            unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    w!(""),
                    WINDOW_STYLE::default(),
                    0,
                    0,
                    0,
                    0,
                    Some(HWND_MESSAGE),
                    None,
                    None,
                    None,
                )
            }
            .map_err(|e| format!("Could not create clipboard helper window: {e}"))?,
        );

        let (snapshot, clipboard_sequence) = {
            let _lock = open_clipboard_with_retry(owner.0, cancel)?;
            if cancel.is_cancelled() {
                return Err("Cancelled".into());
            }
            if creator_foreground_hwnd() != Some(target_hwnd) {
                return Err("Migaku Card Creator lost focus before pasting.".into());
            }
            let snapshot = snapshot_clipboard(&formats);
            if let Err(err) = unsafe { EmptyClipboard() } {
                return Err(format!("Could not clear clipboard: {err}"));
            }
            if let Err(err) = set_clipboard_bytes(CF_HDROP_FORMAT, &payload) {
                write_snapshot_locked(&snapshot, &formats);
                return Err(format!("Could not place media files on clipboard: {err}"));
            }
            mark_excluded_from_history(&formats);
            (snapshot, unsafe { GetClipboardSequenceNumber() })
        };

        if cancel.is_cancelled() {
            restore_clipboard(owner.0, clipboard_sequence, &snapshot, &formats);
            return Err("Cancelled".into());
        }
        if clipboard_sequence != 0
            && unsafe { GetClipboardSequenceNumber() } != clipboard_sequence
        {
            return Err("Clipboard changed before pasting. Use Open folder to attach manually.".into());
        }
        if creator_foreground_hwnd() != Some(target_hwnd) || any_modifier_or_mouse_down() {
            restore_clipboard(owner.0, clipboard_sequence, &snapshot, &formats);
            return Err("Migaku Card Creator lost focus before pasting. Use Open folder to attach manually.".into());
        }
        if let Err(err) = send_ctrl_v() {
            restore_clipboard(owner.0, clipboard_sequence, &snapshot, &formats);
            return Err(err);
        }
        wait_for_paste_consumption(clipboard_sequence, POST_PASTE_RESTORE_DELAY);
        restore_clipboard(owner.0, clipboard_sequence, &snapshot, &formats);
        Ok(())
    }

    pub(super) fn deliver_files(
        paths: &[PathBuf],
        cancel: &CancelSignal,
        deadline: Instant,
        on_waiting: impl FnOnce(),
    ) -> DeliveryOutcome {
        on_waiting();
        while Instant::now() < deadline {
            if cancel.is_cancelled() {
                return DeliveryOutcome::Cancelled;
            }
            if let Some(hwnd) = creator_foreground_hwnd().filter(|_| !any_modifier_or_mouse_down()) {
                if !sleep_cancellable(SETTLE_DURATION, cancel) {
                    return DeliveryOutcome::Cancelled;
                }
                if creator_foreground_hwnd() == Some(hwnd) && !any_modifier_or_mouse_down() {
                    return match paste_hdrop(hwnd, paths, cancel) {
                        Ok(()) => DeliveryOutcome::Delivered,
                        Err(_) if cancel.is_cancelled() => DeliveryOutcome::Cancelled,
                        Err(reason) => DeliveryOutcome::ManualFallback(reason),
                    };
                }
            }
            if !sleep_cancellable(POLL_INTERVAL, cancel) {
                return DeliveryOutcome::Cancelled;
            }
        }
        if cancel.is_cancelled() {
            DeliveryOutcome::Cancelled
        } else {
            DeliveryOutcome::ManualFallback(
                "Timed out waiting for Migaku Card Creator. Use Open folder to attach manually."
                    .into(),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_migaku_creator_popup_and_tabbed_browser_titles() {
        assert!(is_migaku_creator_title("Migaku | Card Creator"));
        assert!(is_migaku_creator_title("Migaku | Card Creator - Google Chrome"));
        assert!(is_migaku_creator_title("Migaku | Card Creator - Brave"));
        assert!(is_migaku_creator_title("Migaku | Card Creator - Microsoft Edge"));
        assert!(is_migaku_creator_title("Migaku | Card Creator — Vivaldi"));
        assert!(!is_migaku_creator_title("Migaku | Dashboard"));
        assert!(!is_migaku_creator_title("GSM TextFeed - Google Chrome"));
        assert!(!is_migaku_creator_title("Migaku | Card Creator Helper"));
    }

    #[test]
    fn matches_supported_browsers_and_rejects_unrelated_apps() {
        assert!(is_supported_creator_window("Migaku | Card Creator", "brave.exe"));
        assert!(is_supported_creator_window(
            "Migaku | Card Creator - Google Chrome",
            "CHROME.EXE"
        ));
        assert!(is_supported_creator_window(
            "Migaku | Card Creator - Microsoft Edge",
            "msedge.exe"
        ));
        assert!(!is_supported_creator_window("Migaku | Card Creator", "notepad.exe"));
        assert!(!is_supported_creator_window("Migaku | Card Creator", "cmd.exe"));
    }

    #[test]
    fn builds_valid_cf_hdrop_payload_and_strips_extended_prefix() {
        let paths = vec![
            PathBuf::from(r"\\?\C:\Media\shot.webp"),
            PathBuf::from(r"\\?\UNC\server\share\voice.wav"),
        ];
        let bytes = build_cf_hdrop_bytes(&paths).unwrap();
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 20);
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);

        let units: Vec<u16> = bytes[20..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let expected: Vec<u16> = "C:\\Media\\shot.webp\0\\\\server\\share\\voice.wav\0\0"
            .encode_utf16()
            .collect();
        assert_eq!(units, expected);
        assert!(build_cf_hdrop_bytes(&[]).is_err());
    }

    #[test]
    fn normalizes_unicode_text_snapshot_and_strips_heap_slack() {
        let raw = vec![0x41, 0x00, 0x42, 0x00, 0x00, 0x00, 0xDE, 0xAD];
        assert_eq!(
            normalize_unicode_text_bytes(&raw).as_deref(),
            Some([0x41, 0x00, 0x42, 0x00, 0x00, 0x00].as_slice())
        );
        // Appends UTF-16 NUL if missing and drops trailing odd byte
        let unterminated = vec![0x41, 0x00, 0xFF];
        assert_eq!(
            normalize_unicode_text_bytes(&unterminated).as_deref(),
            Some([0x41, 0x00, 0x00, 0x00].as_slice())
        );
        assert_eq!(normalize_unicode_text_bytes(&[0x41]), None);
    }

    #[test]
    fn validates_snapshot_formats_and_enforces_budget_and_signatures() {
        let mut png = PNG_SIGNATURE.to_vec();
        png.extend_from_slice(&[0x00, 0x01, 0x02]);
        assert_eq!(
            validate_snapshot_entry(SnapshotFormatKind::Png, &png, 1024),
            Some(png.clone())
        );
        assert_eq!(
            validate_snapshot_entry(SnapshotFormatKind::Png, b"not a png", 1024),
            None
        );
        assert_eq!(
            validate_snapshot_entry(SnapshotFormatKind::Dib, &[0u8; 39], 1024),
            None
        );
        assert_eq!(
            validate_snapshot_entry(SnapshotFormatKind::Dib, &[0u8; 40], 1024),
            Some(vec![0u8; 40])
        );
        assert_eq!(
            validate_snapshot_entry(SnapshotFormatKind::Locale, &[1, 2, 3, 4, 9, 9], 1024),
            Some(vec![1, 2, 3, 4])
        );
        assert_eq!(
            validate_snapshot_entry(SnapshotFormatKind::Html, b"<html>hi</html>", 5),
            None
        );
    }

    #[test]
    fn restore_decision_skips_zero_or_modified_sequence_numbers() {
        assert!(should_restore_clipboard(42, 42));
        assert!(!should_restore_clipboard(42, 43));
        assert!(!should_restore_clipboard(0, 0));
    }
}
