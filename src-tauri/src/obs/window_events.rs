//! Out-of-context events are delivered on Tauri's existing UI message pump.
//! Record foreground identities before coalescing notifications. Window titles
//! and executable paths are resolved outside the callback.
use super::*;
use std::cell::RefCell;
use tokio::sync::{mpsc, watch};
use windows::Win32::{
    Foundation::HWND,
    UI::{
        Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
        WindowsAndMessaging::{
            GetAncestor, GetForegroundWindow, IsWindowVisible, EVENT_OBJECT_DESTROY,
            EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_REORDER,
            EVENT_OBJECT_SHOW, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
            EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MOVESIZEEND, GA_ROOT, WINEVENT_OUTOFCONTEXT,
        },
    },
};

struct Hooks {
    handles: Vec<HWINEVENTHOOK>,
    focus: watch::Sender<()>,
    emulator: mpsc::Sender<usize>,
    obs: Obs,
}
impl Drop for Hooks {
    fn drop(&mut self) {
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
        if matches!(
            event,
            EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND
        ) {
            session.window_focus.notify_one();
        } else {
            session.window_dirty.notify_one();
        }
    });
}

pub(super) fn start(app: &tauri::AppHandle, obs: Obs) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let (focus, mut changes) = watch::channel(());
        let (emulator, mut titles) = mpsc::channel(128);
        let mut hooks = Hooks {
            handles: Vec::new(),
            focus,
            emulator,
            obs: obs.clone(),
        };
        for (first, last) in [
            (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
            (EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_NAMECHANGE),
            (EVENT_OBJECT_DESTROY, EVENT_OBJECT_REORDER),
            (EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MOVESIZEEND),
            (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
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
        crate::capture_windows::record_focus(unsafe { GetForegroundWindow() });
        obs.0.session.window_hooks.store(true, Ordering::Relaxed);
        let window_obs = obs.clone();
        tauri::async_runtime::spawn(async move {
            let session = &window_obs.0.session;
            let mut next_geometry = tokio::time::Instant::now();
            loop {
                // A foreground or minimize event can interrupt geometry throttling.
                // One pending permit is enough: sample the current HWND state.
                let focus = tokio::select! {
                    biased;
                    _ = session.window_focus.notified() => true,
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
                if !focus {
                    next_geometry += Duration::from_millis(65);
                }
            }
        });
        let focus_app = handle.clone();
        tauri::async_runtime::spawn(async move {
            let mut previous = None;
            loop {
                let hwnd = unsafe { GetForegroundWindow() };
                game_audio::observe_foreground(&focus_app, hwnd, &mut previous);
                if let Some(snapshot) = process::window_snapshot(hwnd) {
                    obs.foreground(&focus_app, snapshot);
                }
                if changes.changed().await.is_err() {
                    break;
                }
            }
        });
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
                            &handle,
                            exe,
                            text(&s, "title"),
                        );
                    }
                }
            }
        });
    })
    .map_err(err)
}
