//! Out-of-context WinEvents run on a dedicated background Win32 message pump so
//! system-wide location/focus traffic never contends with Tauri's main UI thread
//! during window dragging or interaction. `EVENT_OBJECT_LOCATIONCHANGE` is only
//! hooked while a game window is actively tracked.
use super::*;
use std::cell::RefCell;
use tokio::sync::{mpsc, watch};
use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    System::Threading::GetCurrentThreadId,
    UI::{
        Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
        WindowsAndMessaging::{
            DispatchMessageW, GetAncestor, GetForegroundWindow, GetMessageW, IsWindowVisible,
            PeekMessageW, PostThreadMessageW, TranslateMessage, EVENT_OBJECT_DESTROY,
            EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_REORDER,
            EVENT_OBJECT_SHOW, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
            EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MOVESIZESTART,
            GA_ROOT, MSG, PM_NOREMOVE, WINEVENT_OUTOFCONTEXT, WM_APP, WM_QUIT, WM_USER,
        },
    },
};

const WM_SYNC_LOCATION_HOOK: u32 = WM_APP + 1;

pub(super) fn observe_foreground(app: &tauri::AppHandle, hwnd: HWND, previous: &mut Option<u64>) {
    let current = hwnd.0 as usize as u64;
    // Windows can briefly report no foreground window during a transfer.
    if current == 0 || *previous == Some(current) {
        return;
    }
    if let Some(from) = previous.replace(current) {
        if let Some(host) = app.try_state::<crate::overlay_host::OverlayHost>() {
            host.foreground_changed(app, from, current);
        }
    }
    game_audio::observe_foreground(app, hwnd);
}

struct Hooks {
    handles: Vec<HWINEVENTHOOK>,
    location_hook: Option<HWINEVENTHOOK>,
    focus: watch::Sender<()>,
    emulator: mpsc::Sender<usize>,
    obs: Obs,
}
impl Drop for Hooks {
    fn drop(&mut self) {
        if let Some(handle) = self.location_hook.take() {
            unsafe {
                let _ = UnhookWinEvent(handle);
            }
        }
        for handle in self.handles.drain(..) {
            unsafe {
                let _ = UnhookWinEvent(handle);
            }
        }
    }
}
thread_local! {static HOOKS: RefCell<Option<Hooks>> = const {RefCell::new(None)};}

unsafe extern "system" fn event(
    _: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    object: i32,
    child: i32,
    _: u32,
    _: u32,
) {
    if hwnd.is_invalid() || child != 0 || (object != 0 && event != EVENT_OBJECT_REORDER) {
        return;
    }
    HOOKS.with_borrow(|hooks| {
        let Some(h) = hooks else { return };
        if event == EVENT_SYSTEM_FOREGROUND {
            crate::capture_windows::record_focus(hwnd);
        }
        if event == EVENT_SYSTEM_FOREGROUND
            || (matches!(event, EVENT_OBJECT_NAMECHANGE | EVENT_OBJECT_SHOW)
                && hwnd == GetForegroundWindow())
        {
            h.focus.send_replace(());
        }
        if matches!(event, EVENT_OBJECT_NAMECHANGE | EVENT_OBJECT_SHOW) {
            let _ = h.emulator.try_send(hwnd.0 as usize);
        }
        let session = &h.obs.0.session;
        let hwnd_raw = hwnd.0 as usize;
        if event == EVENT_OBJECT_LOCATIONCHANGE
            && !session.movesize.is_tracked(hwnd_raw)
            && unsafe { GetAncestor(hwnd, GA_ROOT) } != hwnd
        {
            // Non-tracked child HWNDs (e.g. WebView2/control children) cannot
            // independently occlude the tracked top-level game window.
            return;
        }
        match session.movesize.on_event(event, hwnd_raw, |target| {
            unsafe { GetAncestor(hwnd, GA_ROOT) }.0 as usize == target
        }) {
            window_state::EventAction::Ignore => {}
            window_state::EventAction::Immediate => session.window_focus.notify_one(),
            window_state::EventAction::SettleTarget => session.window_target_moved.notify_one(),
            window_state::EventAction::Dirty => session.window_dirty.notify_one(),
        }
    });
}

fn sync_local_location_hook(session: &session::Session) {
    let want = session.movesize.has_tracked();
    HOOKS.with_borrow_mut(|slot| {
        let Some(hooks) = slot.as_mut() else { return };
        if want && hooks.location_hook.is_none() {
            let hook = unsafe {
                SetWinEventHook(
                    EVENT_OBJECT_LOCATIONCHANGE,
                    EVENT_OBJECT_LOCATIONCHANGE,
                    None,
                    Some(event),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                )
            };
            if !hook.0.is_null() {
                hooks.location_hook = Some(hook);
            }
        } else if !want {
            if let Some(hook) = hooks.location_hook.take() {
                unsafe {
                    let _ = UnhookWinEvent(hook);
                }
            }
        }
    });
}

pub(super) fn sync_location_hook(session: &session::Session) {
    let tid = session.window_events_thread.load(Ordering::Acquire);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_SYNC_LOCATION_HOOK, WPARAM(0), LPARAM(0));
        }
    }
}

pub(super) fn stop(session: &session::Session) {
    let tid = session.window_events_thread.swap(0, Ordering::AcqRel);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

pub(super) fn start(app: &tauri::AppHandle, obs: Obs) -> Result<(), String> {
    let handle = app.clone();
    std::thread::Builder::new()
        .name("gsm-window-events".into())
        .spawn(move || {
            // Ensure this thread's Win32 message queue exists before exposing its TID.
            unsafe {
                let mut msg = MSG::default();
                let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
            }
            let (focus, mut changes) = watch::channel(());
            let (emulator, mut titles) = mpsc::channel(128);
            let mut hooks = Hooks {
                handles: Vec::new(),
                location_hook: None,
                focus,
                emulator,
                obs: obs.clone(),
            };
            for (first, last) in [
                (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
                (EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_NAMECHANGE),
                (EVENT_OBJECT_DESTROY, EVENT_OBJECT_REORDER),
                (EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND),
                (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            ] {
                let hook = unsafe {
                    SetWinEventHook(first, last, None, Some(event), 0, 0, WINEVENT_OUTOFCONTEXT)
                };
                if hook.0.is_null() {
                    crate::desktop_log::warn(
                        &handle,
                        "window",
                        "Window hook unavailable, using periodic foreground checks",
                    );
                    return;
                }
                hooks.handles.push(hook);
            }
            HOOKS.with_borrow_mut(|slot| *slot = Some(hooks));
            let tid = unsafe { GetCurrentThreadId() };
            obs.0.session.window_events_thread.store(tid, Ordering::Release);
            crate::capture_windows::record_focus(unsafe { GetForegroundWindow() });
            obs.0.session.window_hooks.store(true, Ordering::Release);
            sync_local_location_hook(&obs.0.session);

            const TARGET_MOVE_SETTLE_DELAY: Duration = Duration::from_millis(150);
            let window_obs = obs.clone();
            tauri::async_runtime::spawn(async move {
                let session = &window_obs.0.session;
                let mut next_geometry = tokio::time::Instant::now();
                let mut target_settle: Option<tokio::time::Instant> = None;
                loop {
                    // Foreground, minimize, move-start hide, and MOVESIZEEND interrupt
                    // geometry throttling. Non-modal target/Magpie moves and resizes
                    // (Maximize, Win+Left, Alt+Enter, custom/Magpie drags) immediately
                    // hide once the rect actually moves and coalesce redraws on settle.
                    let immediate = tokio::select! {
                        biased;
                        _ = session.window_focus.notified() => {
                            target_settle = None;
                            session.movesize.set_settling(false);
                            true
                        }
                        _ = session.window_target_moved.notified() => {
                            if window_obs.0.shutting_down.load(Ordering::Acquire) {
                                return;
                            }
                            let now = tokio::time::Instant::now();
                            let started = target_settle.is_none();
                            session.movesize.set_settling(true);
                            target_settle = Some(now + TARGET_MOVE_SETTLE_DELAY);
                            // Once moving is already published, stay hidden until settle.
                            // On the first move event, sample immediately so the HUD hides without delay;
                            // throttle retries if a prior zero-delta event did not mark moving.
                            if session.is_window_moving() || (!started && now < next_geometry) {
                                continue;
                            }
                            false
                        }
                        _ = async {
                            tokio::time::sleep_until(target_settle.unwrap()).await;
                        }, if target_settle.is_some() => {
                            target_settle = None;
                            session.movesize.set_settling(false);
                            true
                        }
                        _ = async {
                            session.window_dirty.notified().await;
                            tokio::time::sleep_until(next_geometry).await;
                        } => false,
                    };
                    if window_obs.0.shutting_down.load(Ordering::Acquire) {
                        return;
                    }
                    session.refresh_tracked_window();
                    // Windows can finish its placement just after the focus event.
                    // Let the first geometry notification pick it up immediately.
                    next_geometry = tokio::time::Instant::now();
                    if !immediate {
                        next_geometry += Duration::from_millis(120);
                    }
                }
            });
            let focus_app = handle.clone();
            let focus_obs = obs.clone();
            tauri::async_runtime::spawn(async move {
                let mut previous = None;
                loop {
                    let hwnd = unsafe { GetForegroundWindow() };
                    observe_foreground(&focus_app, hwnd, &mut previous);
                    if let Some(snapshot) = process::window_snapshot(hwnd) {
                        focus_obs.foreground(&focus_app, snapshot);
                    }
                    if changes.changed().await.is_err() {
                        break;
                    }
                }
            });
            let title_app = handle.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(id) = titles.recv().await {
                    let hwnd = HWND(id as *mut _);
                    if unsafe {
                        GetAncestor(hwnd, GA_ROOT) != hwnd
                            || !IsWindowVisible(hwnd).as_bool()
                            || hwnd == GetForegroundWindow()
                    } {
                        continue;
                    }
                    if let Some(s) = process::window_snapshot(hwnd) {
                        let exe = text(&s, "executableName");
                        if [
                            "eden.exe",
                            "yuzu.exe",
                            "suyu.exe",
                            "ryujinx.exe",
                            "lichii.exe",
                            "citron.exe",
                            "sudachi.exe",
                            "torzu.exe",
                        ]
                        .iter()
                        .any(|e| exe.eq_ignore_ascii_case(e))
                        {
                            crate::auto_launcher::notify_foreground_changed(
                                &title_app,
                                exe,
                                text(&s, "title"),
                            );
                        }
                    }
                }
            });

            if !obs.0.shutting_down.load(Ordering::Acquire) {
                loop {
                    let mut msg = MSG::default();
                    let status = unsafe { GetMessageW(&mut msg, None, 0, 0) };
                    if status.0 <= 0 {
                        break;
                    }
                    if msg.message == WM_SYNC_LOCATION_HOOK {
                        sync_local_location_hook(&obs.0.session);
                        continue;
                    }
                    unsafe {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            }

            let _ = obs
                .0
                .session
                .window_events_thread
                .compare_exchange(tid, 0, Ordering::AcqRel, Ordering::Acquire);
            HOOKS.with_borrow_mut(|slot| *slot = None);
        })
        .map(|_| ())
        .map_err(err)
}
