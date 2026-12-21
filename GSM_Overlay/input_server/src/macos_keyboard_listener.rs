use rdev::{
    Button as MouseButton, Event as KeyboardEvent, EventType as KeyboardEventType,
    Key as KeyboardKey,
};
use std::time::SystemTime;

const EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const EVENT_LEFT_MOUSE_UP: u32 = 2;
const EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const EVENT_RIGHT_MOUSE_UP: u32 = 4;
const EVENT_KEY_DOWN: u32 = 10;
const EVENT_KEY_UP: u32 = 11;
const EVENT_FLAGS_CHANGED: u32 = 12;
const EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const EVENT_OTHER_MOUSE_UP: u32 = 26;

#[cfg(target_os = "macos")]
const EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
#[cfg(target_os = "macos")]
const EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

#[cfg(target_os = "macos")]
const EVENT_FIELD_MOUSE_BUTTON_NUMBER: u32 = 3;
#[cfg(target_os = "macos")]
const EVENT_FIELD_KEYBOARD_KEYCODE: u32 = 9;

// CoreGraphics modifier masks (CGEventFlags).
const FLAG_ALPHA_SHIFT: u64 = 0x0001_0000;
const FLAG_SHIFT: u64 = 0x0002_0000;
const FLAG_CONTROL: u64 = 0x0004_0000;
const FLAG_ALTERNATE: u64 = 0x0008_0000;
const FLAG_COMMAND: u64 = 0x0010_0000;

// Device-dependent left/right modifier bits from <IOKit/hidsystem/IOLLEvent.h>.
const NX_DEVICE_LCTL: u64 = 0x0000_0001;
const NX_DEVICE_LSHIFT: u64 = 0x0000_0002;
const NX_DEVICE_RSHIFT: u64 = 0x0000_0004;
const NX_DEVICE_LCMD: u64 = 0x0000_0008;
const NX_DEVICE_RCMD: u64 = 0x0000_0010;
const NX_DEVICE_LALT: u64 = 0x0000_0020;
const NX_DEVICE_RALT: u64 = 0x0000_0040;
const NX_DEVICE_RCTL: u64 = 0x0000_2000;

#[cfg(target_os = "macos")]
const EVENT_MASK: u64 = (1 << EVENT_LEFT_MOUSE_DOWN)
    | (1 << EVENT_LEFT_MOUSE_UP)
    | (1 << EVENT_RIGHT_MOUSE_DOWN)
    | (1 << EVENT_RIGHT_MOUSE_UP)
    | (1 << EVENT_KEY_DOWN)
    | (1 << EVENT_KEY_UP)
    | (1 << EVENT_FLAGS_CHANGED)
    | (1 << EVENT_OTHER_MOUSE_DOWN)
    | (1 << EVENT_OTHER_MOUSE_UP);

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use crate::KeyboardStop;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::io;
    use std::ptr::null_mut;

    type CFMachPortRef = *mut c_void;
    type CFAllocatorRef = *const c_void;
    type CFRunLoopSourceRef = *mut c_void;
    pub(crate) type CFRunLoopRef = *mut c_void;
    type CFRunLoopMode = *const c_void;
    type CGEventTapProxy = *mut c_void;
    type CGEventRef = *mut c_void;
    type CFIndex = isize;

    const TAP_LOCATION_HID: u32 = 0;
    const TAP_LOCATION_SESSION: u32 = 1;
    const TAP_PLACEMENT_HEAD_INSERT: u32 = 0;
    const TAP_OPTION_LISTEN_ONLY: u32 = 1;

    type TapCallback = unsafe extern "C" fn(
        proxy: CGEventTapProxy,
        event_type: u32,
        event: CGEventRef,
        user_info: *mut c_void,
    ) -> CGEventRef;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventTapCreate(
            tap: u32,
            place: u32,
            options: u32,
            events_of_interest: u64,
            callback: TapCallback,
            user_info: *mut c_void,
        ) -> CFMachPortRef;
        fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
        fn CGEventGetFlags(event: CGEventRef) -> u64;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFMachPortCreateRunLoopSource(
            allocator: CFAllocatorRef,
            port: CFMachPortRef,
            order: CFIndex,
        ) -> CFRunLoopSourceRef;
        fn CFMachPortInvalidate(port: CFMachPortRef);
        fn CFRunLoopGetCurrent() -> CFRunLoopRef;
        fn CFRunLoopAddSource(
            run_loop: CFRunLoopRef,
            source: CFRunLoopSourceRef,
            mode: CFRunLoopMode,
        );
        fn CFRunLoopRemoveSource(
            run_loop: CFRunLoopRef,
            source: CFRunLoopSourceRef,
            mode: CFRunLoopMode,
        );
        fn CFRunLoopRunInMode(
            mode: CFRunLoopMode,
            seconds: f64,
            return_after_source_handled: u8,
        ) -> i32;
        fn CFRunLoopStop(run_loop: CFRunLoopRef);
        fn CFRetain(cf: *const c_void) -> *const c_void;
        fn CFRelease(cf: *const c_void);
        static kCFRunLoopCommonModes: CFRunLoopMode;
        static kCFRunLoopDefaultMode: CFRunLoopMode;
    }

    pub(crate) unsafe fn stop_run_loop(run_loop: CFRunLoopRef) {
        if !run_loop.is_null() {
            CFRunLoopStop(run_loop);
        }
    }

    struct TapState {
        callback: Box<dyn FnMut(KeyboardEvent)>,
        tap: CFMachPortRef,
        last_flags: u64,
    }

    thread_local! {
        static TAP_STATE: RefCell<Option<TapState>> = RefCell::new(None);
    }

    unsafe extern "C" fn event_tap_callback(
        _proxy: CGEventTapProxy,
        event_type: u32,
        event: CGEventRef,
        _user_info: *mut c_void,
    ) -> CGEventRef {
        if matches!(
            event_type,
            EVENT_TAP_DISABLED_BY_TIMEOUT | EVENT_TAP_DISABLED_BY_USER_INPUT
        ) {
            TAP_STATE.with(|slot| {
                if let Some(state) = slot.borrow().as_ref() {
                    if !state.tap.is_null() {
                        CGEventTapEnable(state.tap, true);
                    }
                }
            });
            return event;
        }

        if event.is_null() {
            return event;
        }

        let keycode = match event_type {
            EVENT_KEY_DOWN | EVENT_KEY_UP | EVENT_FLAGS_CHANGED => {
                u16::try_from(CGEventGetIntegerValueField(event, EVENT_FIELD_KEYBOARD_KEYCODE)).ok()
            }
            _ => None,
        };
        let mouse_button = match event_type {
            EVENT_OTHER_MOUSE_DOWN | EVENT_OTHER_MOUSE_UP => {
                Some(CGEventGetIntegerValueField(event, EVENT_FIELD_MOUSE_BUTTON_NUMBER))
            }
            _ => None,
        };
        let flags = if event_type == EVENT_FLAGS_CHANGED {
            CGEventGetFlags(event)
        } else {
            0
        };

        TAP_STATE.with(|slot| {
            if let Some(state) = slot.borrow_mut().as_mut() {
                let converted = translate_event(
                    event_type,
                    keycode,
                    mouse_button,
                    flags,
                    &mut state.last_flags,
                );
                if let Some(keyboard_event) = converted {
                    (state.callback)(keyboard_event);
                }
            }
        });

        event
    }

    /// Listen for physical macOS keyboard and mouse transitions without touching
    /// main-thread-only HIToolbox/TIS APIs.
    ///
    /// `rdev 0.5.3` calls `TISCopyCurrentKeyboardInputSource()` on every `KeyDown`
    /// to populate `Event.name`. When called from a background thread on macOS 10.15+,
    /// HIToolbox aborts the process with `SIGTRAP` (`dispatch_assert_queue(main_queue)`).
    /// GSM only consumes `EventType`, so reading `kCGKeyboardEventKeycode` and
    /// `CGEventFlags` directly avoids the crash and also captures `OtherMouseDown`/Up
    /// (`Mouse4`/`Mouse5`), `ControlRight`, and `F13`-`F20`.
    ///
    /// Runs on its own dedicated background thread's `CFRunLoop` and exits cleanly
    /// when `stop` signals `CFRunLoopStop`, tearing down the event tap before returning.
    pub(crate) fn listen_with_stop<T>(callback: T, stop: &KeyboardStop) -> Result<(), io::Error>
    where
        T: FnMut(KeyboardEvent) + 'static,
    {
        TAP_STATE.with(|slot| {
            let mut slot = slot.borrow_mut();
            if slot.is_some() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "macOS keyboard listener is already running on this thread",
                ));
            }
            *slot = Some(TapState {
                callback: Box::new(callback),
                tap: null_mut(),
                last_flags: 0,
            });
            Ok(())
        })?;

        let tap = unsafe {
            let hid = CGEventTapCreate(
                TAP_LOCATION_HID,
                TAP_PLACEMENT_HEAD_INSERT,
                TAP_OPTION_LISTEN_ONLY,
                EVENT_MASK,
                event_tap_callback,
                null_mut(),
            );
            if !hid.is_null() {
                hid
            } else {
                CGEventTapCreate(
                    TAP_LOCATION_SESSION,
                    TAP_PLACEMENT_HEAD_INSERT,
                    TAP_OPTION_LISTEN_ONLY,
                    EVENT_MASK,
                    event_tap_callback,
                    null_mut(),
                )
            }
        };

        if tap.is_null() {
            clear_state();
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "macOS Input Monitoring or Accessibility permission is required for global hotkeys. If GSM was recently updated, toggle it off and back on in System Settings > Privacy & Security.",
            ));
        }

        let source = unsafe { CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0) };
        if source.is_null() {
            unsafe {
                CFMachPortInvalidate(tap);
                CFRelease(tap.cast());
            }
            clear_state();
            return Err(io::Error::new(
                io::ErrorKind::Other,
                "Failed to create macOS CFRunLoopSource for global keyboard listener",
            ));
        }

        TAP_STATE.with(|slot| {
            if let Some(state) = slot.borrow_mut().as_mut() {
                state.tap = tap;
            }
        });

        unsafe {
            let run_loop = CFRunLoopGetCurrent();
            CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            CFRetain(run_loop.cast());
            if stop.register_macos_run_loop(run_loop) {
                while !stop.is_stopped() {
                    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.25, 0);
                }
                if let Some(retained) = stop.take_macos_run_loop() {
                    CFRelease(retained.cast());
                }
            } else {
                CFRelease(run_loop.cast());
            }
            CGEventTapEnable(tap, false);
            CFRunLoopRemoveSource(run_loop, source, kCFRunLoopCommonModes);
            CFMachPortInvalidate(tap);
            CFRelease(source.cast());
            CFRelease(tap.cast());
        }
        clear_state();
        Ok(())
    }

    fn clear_state() {
        TAP_STATE.with(|slot| {
            *slot.borrow_mut() = None;
        });
    }
}

#[cfg(target_os = "macos")]
pub(crate) use native::{listen_with_stop, stop_run_loop, CFRunLoopRef};

fn translate_event(
    event_type: u32,
    keycode: Option<u16>,
    mouse_button: Option<i64>,
    flags: u64,
    last_flags: &mut u64,
) -> Option<KeyboardEvent> {
    let event_type = match event_type {
        EVENT_LEFT_MOUSE_DOWN => KeyboardEventType::ButtonPress(MouseButton::Left),
        EVENT_LEFT_MOUSE_UP => KeyboardEventType::ButtonRelease(MouseButton::Left),
        EVENT_RIGHT_MOUSE_DOWN => KeyboardEventType::ButtonPress(MouseButton::Right),
        EVENT_RIGHT_MOUSE_UP => KeyboardEventType::ButtonRelease(MouseButton::Right),
        EVENT_OTHER_MOUSE_DOWN | EVENT_OTHER_MOUSE_UP => {
            let button = mouse_button_from_number(mouse_button?)?;
            if event_type == EVENT_OTHER_MOUSE_DOWN {
                KeyboardEventType::ButtonPress(button)
            } else {
                KeyboardEventType::ButtonRelease(button)
            }
        }
        EVENT_KEY_DOWN => KeyboardEventType::KeyPress(key_from_cg_keycode(keycode?)),
        EVENT_KEY_UP => KeyboardEventType::KeyRelease(key_from_cg_keycode(keycode?)),
        EVENT_FLAGS_CHANGED => {
            let code = keycode?;
            let pressed = modifier_is_pressed(code, flags, *last_flags)?;
            *last_flags = flags;
            let key = key_from_cg_keycode(code);
            if pressed {
                KeyboardEventType::KeyPress(key)
            } else {
                KeyboardEventType::KeyRelease(key)
            }
        }
        _ => return None,
    };

    Some(KeyboardEvent {
        time: SystemTime::now(),
        name: None,
        event_type,
    })
}

fn mouse_button_from_number(button_number: i64) -> Option<MouseButton> {
    match button_number {
        2 => Some(MouseButton::Middle),
        // macOS reports extra mouse buttons starting at 3 (Mouse4 = 3, Mouse5 = 4),
        // matching MouseButton::Unknown(1) / Unknown(2) expected by input_server.
        3 => Some(MouseButton::Unknown(1)),
        4 => Some(MouseButton::Unknown(2)),
        _ => None,
    }
}

fn modifier_is_pressed(keycode: u16, flags: u64, prev_flags: u64) -> Option<bool> {
    let (device_mask, generic_mask) = match keycode {
        56 => (Some(NX_DEVICE_LSHIFT), FLAG_SHIFT),
        60 => (Some(NX_DEVICE_RSHIFT), FLAG_SHIFT),
        59 => (Some(NX_DEVICE_LCTL), FLAG_CONTROL),
        62 => (Some(NX_DEVICE_RCTL), FLAG_CONTROL),
        58 => (Some(NX_DEVICE_LALT), FLAG_ALTERNATE),
        61 => (Some(NX_DEVICE_RALT), FLAG_ALTERNATE),
        55 => (Some(NX_DEVICE_LCMD), FLAG_COMMAND),
        54 => (Some(NX_DEVICE_RCMD), FLAG_COMMAND),
        57 => (None, FLAG_ALPHA_SHIFT),
        _ => return None,
    };

    if let Some(device_mask) = device_mask {
        let pair_mask = match generic_mask {
            FLAG_SHIFT => NX_DEVICE_LSHIFT | NX_DEVICE_RSHIFT,
            FLAG_CONTROL => NX_DEVICE_LCTL | NX_DEVICE_RCTL,
            FLAG_ALTERNATE => NX_DEVICE_LALT | NX_DEVICE_RALT,
            FLAG_COMMAND => NX_DEVICE_LCMD | NX_DEVICE_RCMD,
            _ => device_mask,
        };
        // Real macOS hardware HID events populate the device-side bits; virtual
        // or remapped keyboards may set only the generic CGEventFlagMask bit.
        if (flags & pair_mask) != 0 || (prev_flags & pair_mask) != 0 {
            return Some((flags & device_mask) != 0);
        }
    }

    Some((flags & generic_mask) != 0)
}

fn key_from_cg_keycode(code: u16) -> KeyboardKey {
    match code {
        0 => KeyboardKey::KeyA,
        1 => KeyboardKey::KeyS,
        2 => KeyboardKey::KeyD,
        3 => KeyboardKey::KeyF,
        4 => KeyboardKey::KeyH,
        5 => KeyboardKey::KeyG,
        6 => KeyboardKey::KeyZ,
        7 => KeyboardKey::KeyX,
        8 => KeyboardKey::KeyC,
        9 => KeyboardKey::KeyV,
        11 => KeyboardKey::KeyB,
        12 => KeyboardKey::KeyQ,
        13 => KeyboardKey::KeyW,
        14 => KeyboardKey::KeyE,
        15 => KeyboardKey::KeyR,
        16 => KeyboardKey::KeyY,
        17 => KeyboardKey::KeyT,
        18 => KeyboardKey::Num1,
        19 => KeyboardKey::Num2,
        20 => KeyboardKey::Num3,
        21 => KeyboardKey::Num4,
        22 => KeyboardKey::Num6,
        23 => KeyboardKey::Num5,
        24 => KeyboardKey::Equal,
        25 => KeyboardKey::Num9,
        26 => KeyboardKey::Num7,
        27 => KeyboardKey::Minus,
        28 => KeyboardKey::Num8,
        29 => KeyboardKey::Num0,
        30 => KeyboardKey::RightBracket,
        31 => KeyboardKey::KeyO,
        32 => KeyboardKey::KeyU,
        33 => KeyboardKey::LeftBracket,
        34 => KeyboardKey::KeyI,
        35 => KeyboardKey::KeyP,
        36 => KeyboardKey::Return,
        37 => KeyboardKey::KeyL,
        38 => KeyboardKey::KeyJ,
        39 => KeyboardKey::Quote,
        40 => KeyboardKey::KeyK,
        41 => KeyboardKey::SemiColon,
        42 => KeyboardKey::BackSlash,
        43 => KeyboardKey::Comma,
        44 => KeyboardKey::Slash,
        45 => KeyboardKey::KeyN,
        46 => KeyboardKey::KeyM,
        47 => KeyboardKey::Dot,
        48 => KeyboardKey::Tab,
        49 => KeyboardKey::Space,
        50 => KeyboardKey::BackQuote,
        51 => KeyboardKey::Backspace,
        53 => KeyboardKey::Escape,
        54 => KeyboardKey::MetaRight,
        55 => KeyboardKey::MetaLeft,
        56 => KeyboardKey::ShiftLeft,
        57 => KeyboardKey::CapsLock,
        58 => KeyboardKey::Alt,
        59 => KeyboardKey::ControlLeft,
        60 => KeyboardKey::ShiftRight,
        61 => KeyboardKey::AltGr,
        62 => KeyboardKey::ControlRight,
        63 => KeyboardKey::Function,
        // F13-F20 mapped to the same Unknown(124..=131) codes used by parse_manual_hotkey_key.
        64 => KeyboardKey::Unknown(128),  // F17
        79 => KeyboardKey::Unknown(129),  // F18
        80 => KeyboardKey::Unknown(130),  // F19
        90 => KeyboardKey::Unknown(131),  // F20
        96 => KeyboardKey::F5,
        97 => KeyboardKey::F6,
        98 => KeyboardKey::F7,
        99 => KeyboardKey::F3,
        100 => KeyboardKey::F8,
        101 => KeyboardKey::F9,
        103 => KeyboardKey::F11,
        105 => KeyboardKey::Unknown(124), // F13
        106 => KeyboardKey::Unknown(127), // F16
        107 => KeyboardKey::Unknown(125), // F14
        109 => KeyboardKey::F10,
        111 => KeyboardKey::F12,
        113 => KeyboardKey::Unknown(126), // F15
        114 => KeyboardKey::Insert,
        115 => KeyboardKey::Home,
        116 => KeyboardKey::PageUp,
        117 => KeyboardKey::Delete,
        118 => KeyboardKey::F4,
        119 => KeyboardKey::End,
        120 => KeyboardKey::F2,
        121 => KeyboardKey::PageDown,
        122 => KeyboardKey::F1,
        123 => KeyboardKey::LeftArrow,
        124 => KeyboardKey::RightArrow,
        125 => KeyboardKey::DownArrow,
        126 => KeyboardKey::UpArrow,
        other => KeyboardKey::Unknown(other.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_macos_keycodes_including_control_right_nav_and_function_keys() {
        assert_eq!(key_from_cg_keycode(49), KeyboardKey::Space);
        assert_eq!(key_from_cg_keycode(56), KeyboardKey::ShiftLeft);
        assert_eq!(key_from_cg_keycode(60), KeyboardKey::ShiftRight);
        assert_eq!(key_from_cg_keycode(59), KeyboardKey::ControlLeft);
        assert_eq!(key_from_cg_keycode(62), KeyboardKey::ControlRight);
        assert_eq!(key_from_cg_keycode(58), KeyboardKey::Alt);
        assert_eq!(key_from_cg_keycode(61), KeyboardKey::AltGr);
        assert_eq!(key_from_cg_keycode(55), KeyboardKey::MetaLeft);
        assert_eq!(key_from_cg_keycode(54), KeyboardKey::MetaRight);
        assert_eq!(key_from_cg_keycode(117), KeyboardKey::Delete);
        assert_eq!(key_from_cg_keycode(105), KeyboardKey::Unknown(124)); // F13
        assert_eq!(key_from_cg_keycode(90), KeyboardKey::Unknown(131)); // F20
    }

    #[test]
    fn decodes_multi_modifier_flags_changed_transitions_accurately() {
        let mut last = 0u64;

        // Press Left Shift -> KeyPress(ShiftLeft)
        let f1 = FLAG_SHIFT | NX_DEVICE_LSHIFT;
        let e1 = translate_event(EVENT_FLAGS_CHANGED, Some(56), None, f1, &mut last).unwrap();
        assert_eq!(e1.event_type, KeyboardEventType::KeyPress(KeyboardKey::ShiftLeft));

        // Press Left Command while holding Left Shift -> KeyPress(MetaLeft)
        let f2 = f1 | FLAG_COMMAND | NX_DEVICE_LCMD;
        let e2 = translate_event(EVENT_FLAGS_CHANGED, Some(55), None, f2, &mut last).unwrap();
        assert_eq!(e2.event_type, KeyboardEventType::KeyPress(KeyboardKey::MetaLeft));

        // Press Right Shift while holding Left Shift + Command -> KeyPress(ShiftRight)
        let f3 = f2 | NX_DEVICE_RSHIFT;
        let e3 = translate_event(EVENT_FLAGS_CHANGED, Some(60), None, f3, &mut last).unwrap();
        assert_eq!(e3.event_type, KeyboardEventType::KeyPress(KeyboardKey::ShiftRight));

        // Release Left Shift while Right Shift + Command are still held -> KeyRelease(ShiftLeft)
        let f4 = FLAG_SHIFT | NX_DEVICE_RSHIFT | FLAG_COMMAND | NX_DEVICE_LCMD;
        let e4 = translate_event(EVENT_FLAGS_CHANGED, Some(56), None, f4, &mut last).unwrap();
        assert_eq!(e4.event_type, KeyboardEventType::KeyRelease(KeyboardKey::ShiftLeft));

        // Release Right Shift while Command is still held -> KeyRelease(ShiftRight)
        let f5 = FLAG_COMMAND | NX_DEVICE_LCMD;
        let e5 = translate_event(EVENT_FLAGS_CHANGED, Some(60), None, f5, &mut last).unwrap();
        assert_eq!(e5.event_type, KeyboardEventType::KeyRelease(KeyboardKey::ShiftRight));

        // Release Command -> KeyRelease(MetaLeft)
        let e6 = translate_event(EVENT_FLAGS_CHANGED, Some(55), None, 0, &mut last).unwrap();
        assert_eq!(e6.event_type, KeyboardEventType::KeyRelease(KeyboardKey::MetaLeft));
    }

    #[test]
    fn decodes_virtual_modifier_flags_without_device_side_bits() {
        let mut last = 0u64;
        let e1 = translate_event(EVENT_FLAGS_CHANGED, Some(56), None, FLAG_SHIFT, &mut last).unwrap();
        assert_eq!(e1.event_type, KeyboardEventType::KeyPress(KeyboardKey::ShiftLeft));
        let e2 = translate_event(EVENT_FLAGS_CHANGED, Some(56), None, 0, &mut last).unwrap();
        assert_eq!(e2.event_type, KeyboardEventType::KeyRelease(KeyboardKey::ShiftLeft));
    }

    #[test]
    fn decodes_extra_mouse_buttons_as_mouse4_and_mouse5() {
        let mut last = 0u64;
        let m4_down = translate_event(EVENT_OTHER_MOUSE_DOWN, None, Some(3), 0, &mut last).unwrap();
        assert_eq!(m4_down.event_type, KeyboardEventType::ButtonPress(MouseButton::Unknown(1)));
        let m5_up = translate_event(EVENT_OTHER_MOUSE_UP, None, Some(4), 0, &mut last).unwrap();
        assert_eq!(m5_up.event_type, KeyboardEventType::ButtonRelease(MouseButton::Unknown(2)));
        let middle = translate_event(EVENT_OTHER_MOUSE_DOWN, None, Some(2), 0, &mut last).unwrap();
        assert_eq!(middle.event_type, KeyboardEventType::ButtonPress(MouseButton::Middle));
    }
}
