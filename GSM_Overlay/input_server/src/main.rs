mod features;
#[cfg(any(target_os = "windows", test))]
mod gamepad_input;
mod language;
#[cfg(any(target_os = "macos", test))]
mod macos_keyboard_listener;
mod raw_gamepad;
#[cfg(target_os = "windows")]
mod sdl_gamepad;
#[cfg(target_os = "windows")]
mod windows_keyboard_listener;

#[cfg(target_os = "linux")]
use ashpd::desktop::{
    global_shortcuts::{
        BindShortcutsOptions, ConfigureShortcutsOptions, GlobalShortcuts, NewShortcut, Shortcut,
    },
    CreateSessionOptions,
};
#[cfg(target_os = "linux")]
use ashpd::zbus;
use clap::Parser;
use features::{FeatureRegistry, ServiceFeature, PROTOCOL_VERSION};
use futures_util::{SinkExt, StreamExt};
use gilrs::{Axis, Button as GamepadButton, Event, EventType, Gilrs};
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
use rdev::listen as listen_global_keyboard;
use rdev::{
    Button as MouseButton, Event as KeyboardEvent, EventType as KeyboardEventType,
    Key as KeyboardKey,
};
use gsm_sudachi::{LanguageService, Request as LanguageRequest, VocabularyRequest, PIPE_ENV};
use language::{DesktopLanguage, Language};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::thread;
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, Mutex, Notify};
use tokio::time;
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{handshake::server::Request, Message},
};
use tracing::{debug, error, info, warn};
#[cfg(target_os = "macos")]
use macos_keyboard_listener::listen as listen_global_keyboard;
#[cfg(target_os = "windows")]
use windows_keyboard_listener::listen as listen_global_keyboard;

/// GSM shared input and high-performance services host (Rust)
///
/// Gamepad capability is the baseline, with configurable Windows listeners.
/// Keyboard/mouse input and tokenizer backends are leased by connected clients.
#[derive(Parser, Debug)]
#[command(author, version, about)]
struct Args {
    /// Bind address, e.g. 127.0.0.1
    #[arg(long, default_value = "127.0.0.1")]
    host: String,

    /// Port for the websocket server. Use 0 to let the OS choose an available port.
    #[arg(long, default_value_t = 0)]
    port: u16,

    /// Optional baseline capabilities to enable before clients connect.
    /// Gamepad capability is always available; its Windows listeners are configurable.
    #[arg(long = "enable", value_delimiter = ',')]
    enable_features: Vec<String>,
}

#[cfg(any(target_os = "linux", test))]
const MANUAL_HOTKEY_ACTION_ID: &str = "manual-show";
#[cfg(target_os = "linux")]
const MANUAL_PORTAL_SHORTCUT_ID: &str = "gsm:manual-show";
#[cfg(target_os = "linux")]
const APP_PORTAL_SHORTCUT_PREFIX: &str = "gsm:app:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ServerTokenizerBackend {
    Sudachi,
}

impl ServerTokenizerBackend {
    fn from_value(value: Option<&str>) -> Self {
        match value.map(|v| v.trim().to_ascii_lowercase()) {
            Some(v) if v == "sudachi" => Self::Sudachi,
            _ => Self::Sudachi,
        }
    }

    fn token_source(self) -> &'static str {
        match self {
            Self::Sudachi => "sudachi",
        }
    }

    fn service_feature(self) -> ServiceFeature {
        match self {
            Self::Sudachi => ServiceFeature::Sudachi,
        }
    }
}

// ------------------------- Your numeric button layout -------------------------

#[derive(Copy, Clone, Debug)]
#[repr(u8)]
enum ButtonCode {
    A = 0,
    B = 1,
    X = 2,
    Y = 3,
    LB = 4,
    RB = 5,
    LT = 6, // from trigger axis or trigger button fallback
    RT = 7, // from trigger axis or trigger button fallback
    Back = 8,
    Start = 9,
    LS = 10,
    RS = 11,
    DpadUp = 12,
    DpadDown = 13,
    DpadLeft = 14,
    DpadRight = 15,
    Guide = 16,
}

static GAMEPAD_CAPTURE: GamepadCaptureRegistry = GamepadCaptureRegistry {
    owner: AtomicU64::new(0),
};

#[derive(Debug, Default)]
struct GamepadCaptureRegistry {
    owner: AtomicU64,
}

impl GamepadCaptureRegistry {
    fn acquire(&self, client_id: u64) -> bool {
        match self
            .owner
            .compare_exchange(0, client_id, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => true,
            Err(owner) => owner == client_id,
        }
    }

    fn release(&self, client_id: u64) -> bool {
        self.owner
            .compare_exchange(client_id, 0, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    fn is_owner(&self, client_id: u64) -> bool {
        self.owner() == Some(client_id)
    }

    fn is_active(&self) -> bool {
        self.owner().is_some()
    }

    fn owner(&self) -> Option<u64> {
        match self.owner.load(Ordering::Acquire) {
            0 => None,
            owner => Some(owner),
        }
    }

    fn should_route(&self, client_id: u64, payload: &str) -> bool {
        if !self.is_active() && !payload.contains("\"_captureOwner\"") {
            return true;
        }
        let Some(capture_owner) = gamepad_control_capture_owner(payload) else {
            return true;
        };
        match capture_owner {
            Some(owner_at_emission) => owner_at_emission == client_id,
            None => self.owner().is_none_or(|owner| owner == client_id),
        }
    }

    fn tag_control_payload(&self, payload: String) -> String {
        let owner = self.owner.load(Ordering::Acquire);
        if owner == 0 {
            return payload;
        }

        let Ok(mut value) = serde_json::from_str::<Value>(&payload) else {
            return payload;
        };
        if !matches!(
            value.get("type").and_then(Value::as_str),
            Some("button" | "axis")
        ) {
            return payload;
        }
        let Some(object) = value.as_object_mut() else {
            return payload;
        };
        object.insert("_captureOwner".to_string(), json!(owner));
        value.to_string()
    }
}

fn gamepad_control_capture_owner(payload: &str) -> Option<Option<u64>> {
    let value = serde_json::from_str::<Value>(payload).ok()?;
    if !matches!(
        value.get("type").and_then(Value::as_str),
        Some("button" | "axis")
    ) {
        return None;
    }
    Some(value.get("_captureOwner").and_then(Value::as_u64))
}


fn map_button(btn: GamepadButton) -> Option<ButtonCode> {
    match btn {
        GamepadButton::South => Some(ButtonCode::A),
        GamepadButton::East => Some(ButtonCode::B),
        GamepadButton::West => Some(ButtonCode::X),
        GamepadButton::North => Some(ButtonCode::Y),

        GamepadButton::LeftTrigger => Some(ButtonCode::LB),
        GamepadButton::RightTrigger => Some(ButtonCode::RB),
        GamepadButton::LeftTrigger2 => Some(ButtonCode::LT),
        GamepadButton::RightTrigger2 => Some(ButtonCode::RT),

        GamepadButton::Select => Some(ButtonCode::Back),
        GamepadButton::Start => Some(ButtonCode::Start),

        GamepadButton::LeftThumb => Some(ButtonCode::LS),
        GamepadButton::RightThumb => Some(ButtonCode::RS),

        GamepadButton::DPadUp => Some(ButtonCode::DpadUp),
        GamepadButton::DPadDown => Some(ButtonCode::DpadDown),
        GamepadButton::DPadLeft => Some(ButtonCode::DpadLeft),
        GamepadButton::DPadRight => Some(ButtonCode::DpadRight),

        GamepadButton::Mode => Some(ButtonCode::Guide),

        _ => None,
    }
}

fn axis_name(axis: Axis) -> Option<&'static str> {
    match axis {
        Axis::LeftStickX => Some("left_x"),
        Axis::LeftStickY => Some("left_y"),
        Axis::RightStickX => Some("right_x"),
        Axis::RightStickY => Some("right_y"),
        Axis::LeftZ => Some("lt"),  // triggers commonly mapped here
        Axis::RightZ => Some("rt"), // triggers commonly mapped here
        _ => None,
    }
}

fn digital_pressed(value: f32) -> bool {
    value >= 0.5
}

// ------------------------------ Server state --------------------------------

#[derive(Debug, Clone)]
struct AxisSent {
    value: f32,
    time: Instant,
}

#[derive(Debug, Clone)]
struct GamepadState {
    device_name: String,
    connected: bool,

    buttons: HashMap<u64, bool>,
    axes: HashMap<String, f32>,

    // Rate limiting per axis
    last_axis_sent: HashMap<String, AxisSent>,
}

impl GamepadState {
    fn new(device_name: String) -> Self {
        let mut buttons = HashMap::new();
        for i in 0u64..=16u64 {
            buttons.insert(i, false);
        }

        let mut axes = HashMap::new();
        axes.insert("left_x".into(), 0.0);
        axes.insert("left_y".into(), 0.0);
        axes.insert("right_x".into(), 0.0);
        axes.insert("right_y".into(), 0.0);
        axes.insert("lt".into(), 0.0);
        axes.insert("rt".into(), 0.0);

        Self {
            device_name,
            connected: true,
            buttons,
            axes,
            last_axis_sent: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct Config {
    deadzone: f32,
    trigger_threshold: f32,
    axis_epsilon: f32,
    axis_min_interval: Duration,
    axis_hold_repeat_interval: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            deadzone: 0.15,
            trigger_threshold: 0.5,
            axis_epsilon: 0.02,
            axis_min_interval: Duration::from_secs_f64(1.0 / 120.0),
            axis_hold_repeat_interval: Duration::from_secs_f64(1.0 / 60.0),
        }
    }
}

type SharedStates = Mutex<HashMap<usize, GamepadState>>;
type SharedDeviceBlacklist = Arc<StdMutex<HashSet<String>>>;
type SharedManualHotkey = Arc<StdMutex<ManualHotkeyState>>;

fn baseline_features_from_args(values: &[String]) -> Vec<ServiceFeature> {
    values
        .iter()
        .filter_map(|value| {
            let feature = ServiceFeature::parse(value);
            if feature.is_none() {
                warn!("ignoring unknown baseline feature: {value}");
            }
            feature
        })
        .collect()
}

fn normalize_device_blacklist_entry(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn normalize_device_blacklist(values: Vec<String>) -> HashSet<String> {
    values
        .into_iter()
        .filter_map(|value| normalize_device_blacklist_entry(&value))
        .collect()
}

fn gamepad_device_blacklist_from_env() -> HashSet<String> {
    let Ok(raw) = std::env::var("GSM_GAMEPAD_DEVICE_BLACKLIST") else {
        return HashSet::new();
    };

    let parsed: Result<Vec<String>, _> = serde_json::from_str(&raw);
    match parsed {
        Ok(values) => normalize_device_blacklist(values),
        Err(err) => {
            warn!("failed to parse GSM_GAMEPAD_DEVICE_BLACKLIST: {err}");
            HashSet::new()
        }
    }
}

fn is_device_blacklisted(blacklist: &SharedDeviceBlacklist, device_name: &str) -> bool {
    let Some(normalized) = normalize_device_blacklist_entry(device_name) else {
        return false;
    };
    let guard = blacklist.lock().expect("device blacklist mutex poisoned");
    guard.contains(&normalized)
}

fn device_blacklist_payload(blacklist: &SharedDeviceBlacklist) -> Value {
    let mut devices = {
        let guard = blacklist.lock().expect("device blacklist mutex poisoned");
        guard.iter().cloned().collect::<Vec<_>>()
    };
    devices.sort();
    json!({
        "type": "device_blacklist_updated",
        "devices": devices,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
struct ManualHotkeyModifiers {
    ctrl: bool,
    alt: bool,
    shift: bool,
    cmd: bool,
}

impl ManualHotkeyModifiers {
    fn any(self) -> bool {
        self.ctrl || self.alt || self.shift || self.cmd
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ManualHotkeyBinding {
    modifiers: ManualHotkeyModifiers,
    key: Option<KeyboardKey>,
    mouse_button: Option<MouseButton>,
}

/// An app-level hotkey (toggle window, translate, etc.) routed through the input
/// server when the user enables "route all hotkeys through input server". Evaluated
/// server-side like the manual show-hotkey; only edge transitions are broadcast.
#[derive(Debug, Clone)]
struct AppHotkeyEntry {
    binding: ManualHotkeyBinding,
    #[cfg(target_os = "linux")]
    hotkey: String,
    active: bool,
}

#[derive(Debug, Clone, Default)]
struct ManualHotkeyStatus {
    available: bool,
    error: Option<String>,
    configured_hotkey: Option<String>,
    assigned_hotkey: Option<String>,
}

#[derive(Debug, Default)]
struct ManualHotkeyState {
    binding: Option<ManualHotkeyBinding>,
    binding_label: Option<String>,
    active: bool,
    status: ManualHotkeyStatus,
    /// Allowlist of key identifiers the connected overlay actually reacts to.
    /// Only these inputs are broadcast as `keyboard_event`/`mouse_event`; everything else the
    /// user types is seen by the hook for hotkey evaluation but never leaves the
    /// process. This is what keeps the server from behaving like a keylogger.
    capture_keys: HashSet<String>,
    /// Independent passive subscriptions; removing OCR must not change the
    /// overlay's allowlist, and disconnect automatically releases these keys.
    capture_subscriptions: HashMap<u64, HashSet<String>>,
    /// When true, broadcast *every* keyboard/mouse transition regardless of the allowlist.
    /// Only used transiently while the settings UI is recording a new binding
    /// ("press a key..."), and reset to false as soon as capture ends.
    capture_all: bool,
    /// App-level hotkeys keyed by a stable action id. Evaluated server-side on
    /// every key transition; edges are broadcast as `app_hotkey_event`. Like the
    /// manual show-hotkey this only ever emits configured combos, never raw keys.
    app_hotkeys: HashMap<String, AppHotkeyEntry>,
}

/// Decide whether an input transition should be broadcast to clients as a
/// `keyboard_event`/`mouse_event`. Default-deny: nothing is broadcast unless the input is on the
/// client-supplied allowlist or an explicit capture-all recording session is active.
fn should_broadcast_key(state: &ManualHotkeyState, key_name: &str) -> bool {
    state.capture_all
        || state.capture_keys.contains(key_name)
        || state
            .capture_subscriptions
            .values()
            .any(|keys| keys.contains(key_name))
}

fn manual_hotkey_status_payload(state: &ManualHotkeyState) -> Value {
    json!({
        "type": "keyboard_listener_status",
        "available": state.status.available,
        "error": state.status.error,
        "configuredHotkey": state.status.configured_hotkey,
        "assignedHotkey": state.status.assigned_hotkey,
    })
}

fn set_manual_hotkey_listener_status(
    manual_hotkey: &SharedManualHotkey,
    tx: &broadcast::Sender<String>,
    available: bool,
    error: Option<String>,
) {
    update_hotkey_status(manual_hotkey, tx, available, error, None);
}

fn update_hotkey_status(
    manual_hotkey: &SharedManualHotkey,
    tx: &broadcast::Sender<String>,
    available: bool,
    error: Option<String>,
    assigned_hotkey: Option<String>,
) {
    let payload = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        guard.status.available = available;
        guard.status.error = error;
        guard.status.assigned_hotkey = assigned_hotkey;
        manual_hotkey_status_payload(&guard)
    };
    send_broadcast(tx, payload.to_string(), "keyboard_listener_status");
}

fn parse_manual_hotkey_modifier(token: &str, modifiers: &mut ManualHotkeyModifiers) -> bool {
    match token.trim().to_ascii_lowercase().as_str() {
        "ctrl" => {
            modifiers.ctrl = true;
            true
        }
        "alt" => {
            modifiers.alt = true;
            true
        }
        "shift" => {
            modifiers.shift = true;
            true
        }
        "cmd" => {
            modifiers.cmd = true;
            true
        }
        _ => false,
    }
}

fn parse_manual_hotkey_key(token: &str) -> Result<KeyboardKey, String> {
    let normalized = token.trim().to_ascii_uppercase();
    let key = match normalized.as_str() {
        "A" => KeyboardKey::KeyA,
        "B" => KeyboardKey::KeyB,
        "C" => KeyboardKey::KeyC,
        "D" => KeyboardKey::KeyD,
        "E" => KeyboardKey::KeyE,
        "F" => KeyboardKey::KeyF,
        "G" => KeyboardKey::KeyG,
        "H" => KeyboardKey::KeyH,
        "I" => KeyboardKey::KeyI,
        "J" => KeyboardKey::KeyJ,
        "K" => KeyboardKey::KeyK,
        "L" => KeyboardKey::KeyL,
        "M" => KeyboardKey::KeyM,
        "N" => KeyboardKey::KeyN,
        "O" => KeyboardKey::KeyO,
        "P" => KeyboardKey::KeyP,
        "Q" => KeyboardKey::KeyQ,
        "R" => KeyboardKey::KeyR,
        "S" => KeyboardKey::KeyS,
        "T" => KeyboardKey::KeyT,
        "U" => KeyboardKey::KeyU,
        "V" => KeyboardKey::KeyV,
        "W" => KeyboardKey::KeyW,
        "X" => KeyboardKey::KeyX,
        "Y" => KeyboardKey::KeyY,
        "Z" => KeyboardKey::KeyZ,
        "0" | ")" => KeyboardKey::Num0,
        "1" | "!" => KeyboardKey::Num1,
        "2" | "@" => KeyboardKey::Num2,
        "3" | "#" => KeyboardKey::Num3,
        "4" | "$" => KeyboardKey::Num4,
        "5" | "%" => KeyboardKey::Num5,
        "6" | "^" => KeyboardKey::Num6,
        "7" | "&" => KeyboardKey::Num7,
        "8" | "*" => KeyboardKey::Num8,
        "9" | "(" => KeyboardKey::Num9,
        "SPACE" => KeyboardKey::Space,
        "RETURN" => KeyboardKey::Return,
        "ESCAPE" => KeyboardKey::Escape,
        "BACKSPACE" => KeyboardKey::Backspace,
        "DELETE" => KeyboardKey::Delete,
        "TAB" => KeyboardKey::Tab,
        "UP" => KeyboardKey::UpArrow,
        "DOWN" => KeyboardKey::DownArrow,
        "LEFT" => KeyboardKey::LeftArrow,
        "RIGHT" => KeyboardKey::RightArrow,
        "HOME" => KeyboardKey::Home,
        "END" => KeyboardKey::End,
        "PAGEUP" => KeyboardKey::PageUp,
        "PAGEDOWN" => KeyboardKey::PageDown,
        "INSERT" => KeyboardKey::Insert,
        "F1" => KeyboardKey::F1,
        "F2" => KeyboardKey::F2,
        "F3" => KeyboardKey::F3,
        "F4" => KeyboardKey::F4,
        "F5" => KeyboardKey::F5,
        "F6" => KeyboardKey::F6,
        "F7" => KeyboardKey::F7,
        "F8" => KeyboardKey::F8,
        "F9" => KeyboardKey::F9,
        "F10" => KeyboardKey::F10,
        "F11" => KeyboardKey::F11,
        "F12" => KeyboardKey::F12,
        // rdev 0.5.3 has no F13-F24 variants; on Windows they surface as
        // Key::Unknown(vk) with virtual-key codes 124-135 (matches the listener's
        // pressed_keys set, so manual_hotkey_binding_active works unchanged).
        "F13" => KeyboardKey::Unknown(124),
        "F14" => KeyboardKey::Unknown(125),
        "F15" => KeyboardKey::Unknown(126),
        "F16" => KeyboardKey::Unknown(127),
        "F17" => KeyboardKey::Unknown(128),
        "F18" => KeyboardKey::Unknown(129),
        "F19" => KeyboardKey::Unknown(130),
        "F20" => KeyboardKey::Unknown(131),
        "F21" => KeyboardKey::Unknown(132),
        "F22" => KeyboardKey::Unknown(133),
        "F23" => KeyboardKey::Unknown(134),
        "F24" => KeyboardKey::Unknown(135),
        "-" | "_" => KeyboardKey::Minus,
        "=" | "+" => KeyboardKey::Equal,
        "[" | "{" => KeyboardKey::LeftBracket,
        "]" | "}" => KeyboardKey::RightBracket,
        "\\" | "|" => KeyboardKey::BackSlash,
        ";" | ":" => KeyboardKey::SemiColon,
        "'" | "\"" => KeyboardKey::Quote,
        "," | "<" => KeyboardKey::Comma,
        "." | ">" => KeyboardKey::Dot,
        "/" | "?" => KeyboardKey::Slash,
        "`" | "~" => KeyboardKey::BackQuote,
        _ => return Err(format!("unsupported manual hotkey token: {token}")),
    };
    Ok(key)
}

fn parse_manual_hotkey_mouse_button(token: &str) -> Option<MouseButton> {
    match token.trim().to_ascii_lowercase().as_str() {
        "mouse4" => Some(MouseButton::Unknown(1)),
        "mouse5" => Some(MouseButton::Unknown(2)),
        _ => None,
    }
}

fn parse_manual_hotkey_binding(hotkey: &str) -> Result<ManualHotkeyBinding, String> {
    let tokens = hotkey
        .split('+')
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>();
    if tokens.is_empty() {
        return Err("manual hotkey is empty".to_string());
    }

    let mut modifiers = ManualHotkeyModifiers::default();
    let mut key = None;
    let mut mouse_button = None;
    for token in tokens {
        if parse_manual_hotkey_modifier(token, &mut modifiers) {
            continue;
        }

        if key.is_some() || mouse_button.is_some() {
            return Err("manual hotkey may contain only one non-modifier input".to_string());
        }
        if let Some(button) = parse_manual_hotkey_mouse_button(token) {
            mouse_button = Some(button);
            continue;
        }
        key = Some(parse_manual_hotkey_key(token)?);
    }

    if key.is_none() && mouse_button.is_none() && !modifiers.any() {
        return Err("manual hotkey is empty".to_string());
    }

    Ok(ManualHotkeyBinding {
        modifiers,
        key,
        mouse_button,
    })
}

#[cfg(any(target_os = "linux", test))]
fn portal_keysym(token: &str) -> Result<String, String> {
    let normalized = token.trim().to_ascii_uppercase();
    if normalized.len() == 1 && normalized.as_bytes()[0].is_ascii_alphabetic() {
        return Ok(normalized.to_ascii_lowercase());
    }
    if normalized.len() == 1 && normalized.as_bytes()[0].is_ascii_digit() {
        return Ok(normalized);
    }
    if normalized
        .strip_prefix('F')
        .and_then(|value| value.parse::<u8>().ok())
        .is_some_and(|number| (1..=24).contains(&number))
    {
        return Ok(normalized);
    }

    let keysym = match normalized.as_str() {
        ")" => "0",
        "!" => "1",
        "@" => "2",
        "#" => "3",
        "$" => "4",
        "%" => "5",
        "^" => "6",
        "&" => "7",
        "*" => "8",
        "(" => "9",
        "SPACE" => "space",
        "RETURN" => "Return",
        "ESCAPE" => "Escape",
        "BACKSPACE" => "BackSpace",
        "DELETE" => "Delete",
        "TAB" => "Tab",
        "UP" => "Up",
        "DOWN" => "Down",
        "LEFT" => "Left",
        "RIGHT" => "Right",
        "HOME" => "Home",
        "END" => "End",
        "PAGEUP" => "Page_Up",
        "PAGEDOWN" => "Page_Down",
        "INSERT" => "Insert",
        "-" | "_" => "minus",
        "=" | "+" => "equal",
        "[" | "{" => "bracketleft",
        "]" | "}" => "bracketright",
        "\\" | "|" => "backslash",
        ";" | ":" => "semicolon",
        "'" | "\"" => "apostrophe",
        "," | "<" => "comma",
        "." | ">" => "period",
        "/" | "?" => "slash",
        "`" | "~" => "grave",
        _ => return Err(format!("unsupported portal hotkey token: {token}")),
    };
    Ok(keysym.to_string())
}

#[cfg(any(target_os = "linux", test))]
fn portal_symbol_requires_shift(token: &str) -> bool {
    matches!(
        token.trim(),
        ")" | "!"
            | "@"
            | "#"
            | "$"
            | "%"
            | "^"
            | "&"
            | "*"
            | "("
            | "_"
            | "+"
            | "{"
            | "}"
            | "|"
            | ":"
            | "\""
            | "<"
            | ">"
            | "?"
            | "~"
    )
}

/// Convert GSM's Electron-style accelerator syntax to the trigger syntax from
/// the XDG GlobalShortcuts specification. The portal intentionally requires a
/// non-modifier key and does not support mouse buttons.
#[cfg(any(target_os = "linux", test))]
fn hotkey_to_portal_trigger(hotkey: &str) -> Result<String, String> {
    parse_manual_hotkey_binding(hotkey)?;

    let mut modifiers = ManualHotkeyModifiers::default();
    let mut keysym = None;
    for token in hotkey
        .split('+')
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        if parse_manual_hotkey_modifier(token, &mut modifiers) {
            continue;
        }
        if parse_manual_hotkey_mouse_button(token).is_some() {
            return Err(
                "the XDG GlobalShortcuts portal does not support mouse shortcuts".to_string(),
            );
        }
        if portal_symbol_requires_shift(token) {
            modifiers.shift = true;
        }
        keysym = Some(portal_keysym(token)?);
    }

    let keysym = keysym.ok_or_else(|| {
        "the XDG GlobalShortcuts portal does not support modifier-only shortcuts".to_string()
    })?;
    let mut parts = Vec::with_capacity(5);
    if modifiers.ctrl {
        parts.push("CTRL".to_string());
    }
    if modifiers.alt {
        parts.push("ALT".to_string());
    }
    if modifiers.shift {
        parts.push("SHIFT".to_string());
    }
    if modifiers.cmd {
        parts.push("LOGO".to_string());
    }
    parts.push(keysym);
    Ok(parts.join("+"))
}

fn should_use_wayland_portal(
    linux: bool,
    session_type: Option<&str>,
    wayland_display: Option<&str>,
    backend: Option<&str>,
) -> bool {
    linux
        && !backend.is_some_and(|value| value.trim().eq_ignore_ascii_case("rdev"))
        && (session_type.is_some_and(|value| value.trim().eq_ignore_ascii_case("wayland"))
            || wayland_display.is_some_and(|value| !value.trim().is_empty()))
}

fn is_wayland_session() -> bool {
    should_use_wayland_portal(
        cfg!(target_os = "linux"),
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
        std::env::var("GSM_INPUT_SERVER_BACKEND").ok().as_deref(),
    )
}

fn pressed_modifiers(pressed_keys: &HashSet<KeyboardKey>) -> ManualHotkeyModifiers {
    ManualHotkeyModifiers {
        ctrl: pressed_keys.contains(&KeyboardKey::ControlLeft)
            || pressed_keys.contains(&KeyboardKey::ControlRight),
        alt: pressed_keys.contains(&KeyboardKey::Alt) || pressed_keys.contains(&KeyboardKey::AltGr),
        shift: pressed_keys.contains(&KeyboardKey::ShiftLeft)
            || pressed_keys.contains(&KeyboardKey::ShiftRight),
        cmd: pressed_keys.contains(&KeyboardKey::MetaLeft)
            || pressed_keys.contains(&KeyboardKey::MetaRight),
    }
}

#[cfg(test)]
fn manual_hotkey_binding_active(
    binding: &ManualHotkeyBinding,
    pressed_keys: &HashSet<KeyboardKey>,
) -> bool {
    manual_hotkey_binding_active_with_mouse(binding, pressed_keys, &HashSet::new())
}

fn manual_hotkey_binding_active_with_mouse(
    binding: &ManualHotkeyBinding,
    pressed_keys: &HashSet<KeyboardKey>,
    pressed_mouse_buttons: &HashSet<MouseButton>,
) -> bool {
    let pressed_modifiers = pressed_modifiers(pressed_keys);
    if binding.modifiers.ctrl && !pressed_modifiers.ctrl {
        return false;
    }
    if binding.modifiers.alt && !pressed_modifiers.alt {
        return false;
    }
    if binding.modifiers.shift && !pressed_modifiers.shift {
        return false;
    }
    if binding.modifiers.cmd && !pressed_modifiers.cmd {
        return false;
    }

    if let Some(key) = binding.key {
        return pressed_keys.contains(&key);
    }
    if let Some(button) = binding.mouse_button {
        return pressed_mouse_buttons.contains(&button);
    }
    true
}

// ------------------------------ JSON messages --------------------------------

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
enum ClientMsg {
    /// Local text and account vocabulary never leave this service. Network sync
    /// is owned by Electron, which already owns the account credentials.
    #[serde(rename = "local_vocabulary")]
    LocalVocabulary {
        #[serde(rename = "requestId")]
        request_id: Value,
        request: Value,
    },
    #[serde(rename = "ping")]
    Ping,

    #[serde(rename = "get_service_info")]
    GetServiceInfo,

    #[serde(rename = "get_state")]
    GetState,

    /// Temporarily route controller button/axis events only to this connection.
    /// Ownership is released automatically when the connection closes.
    #[serde(rename = "configure_gamepad_capture")]
    ConfigureGamepadCapture {
        #[serde(default)]
        enabled: bool,
    },

    /// Replace this connection's optional-capability lease. Leases from other
    /// clients remain active and are released automatically on disconnect.
    #[serde(rename = "configure_features")]
    ConfigureFeatures {
        #[serde(default)]
        features: Vec<String>,
    },

    /// Select the Sudachi system dictionary used by this shared service. This
    /// replaces the overlay-owned process environment setting now that Electron
    /// owns the server lifecycle.
    #[serde(rename = "configure_sudachi")]
    ConfigureSudachi {
        #[serde(default)]
        dictionary: String,
    },

    #[serde(rename = "sudachi_status")]
    SudachiStatus,
    #[serde(rename = "prepare_sudachi")]
    PrepareSudachi {
        #[serde(default)]
        dictionary: Option<String>,
    },

    #[serde(rename = "configure_manual_hotkey")]
    ConfigureManualHotkey {
        #[serde(default)]
        enabled: bool,
        #[serde(default)]
        hotkey: String,
    },

    #[serde(rename = "configure_device_blacklist")]
    ConfigureDeviceBlacklist {
        #[serde(default)]
        devices: Vec<String>,
    },

    /// Configure which keyboard/mouse identifiers are broadcast. `keys`, when
    /// present, replaces the allowlist of inputs the overlay reacts to. `captureAll`,
    /// when present, toggles transient "broadcast everything" mode used only while
    /// the settings UI records a new binding. Either field may be omitted so a
    /// client can update one without clobbering the other.
    #[serde(rename = "configure_keyboard_capture")]
    ConfigureKeyboardCapture {
        #[serde(default)]
        keys: Option<Vec<String>>,
        #[serde(default, rename = "captureAll")]
        capture_all: Option<bool>,
    },

    #[serde(rename = "configure_keyboard_subscription")]
    ConfigureKeyboardSubscription {
        #[serde(default)]
        keys: Vec<String>,
    },

    /// Replace the full set of app-level hotkeys evaluated server-side. Each entry
    /// maps a stable action id to a hotkey string (same syntax as the manual
    /// hotkey, e.g. "Alt+Shift+H", "F13", or "Mouse4"). Sent by the Electron
    /// main process when route-all mode is enabled or a mouse hotkey is configured.
    #[serde(rename = "configure_app_hotkeys")]
    ConfigureAppHotkeys {
        #[serde(default)]
        hotkeys: Vec<AppHotkeyConfig>,
    },

    #[serde(rename = "tokenize")]
    Tokenize {
        #[serde(default)]
        text: String,
        #[serde(default, rename = "blockIndex")]
        block_index: i64,
        #[serde(default, rename = "requestId")]
        request_id: Option<Value>,
        #[serde(default)]
        backend: Option<String>,
        // Accepted for older clients; only explicit setup changes the dictionary.
        #[serde(default, rename = "dictionary")]
        _dictionary: Option<String>,
    },

    #[serde(rename = "get_furigana")]
    GetFurigana {
        #[serde(default)]
        text: String,
        #[serde(default, rename = "lineIndex")]
        line_index: i64,
        #[serde(default, rename = "requestId")]
        request_id: Option<Value>,
        #[serde(default)]
        backend: Option<String>,
        // Accepted for older clients; only explicit setup changes the dictionary.
        #[serde(default, rename = "dictionary")]
        _dictionary: Option<String>,
    },

    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize)]
struct AppHotkeyConfig {
    id: String,
    #[serde(default)]
    hotkey: String,
}

fn normalize_stick(v: f32, deadzone: f32) -> f32 {
    if v.abs() < deadzone {
        0.0
    } else {
        v.clamp(-1.0, 1.0)
    }
}

fn normalize_trigger(v: f32) -> f32 {
    // Robust mapping:
    // If v is already 0..1 keep it; else assume -1..1 and map to 0..1.
    if (0.0..=1.0).contains(&v) {
        v
    } else {
        ((v + 1.0) * 0.5).clamp(0.0, 1.0)
    }
}

fn should_send_axis(
    st: &mut GamepadState,
    axis: &str,
    value: f32,
    cfg: &Config,
    now: Instant,
) -> bool {
    if let Some(prev) = st.last_axis_sent.get(axis) {
        let dv = (value - prev.value).abs();
        let dt = now.duration_since(prev.time);
        if dv < cfg.axis_epsilon && dt < cfg.axis_min_interval {
            return false;
        }
    }
    st.last_axis_sent
        .insert(axis.to_string(), AxisSent { value, time: now });
    true
}

fn send_broadcast(tx: &broadcast::Sender<String>, payload: String, label: &str) {
    match tx.send(GAMEPAD_CAPTURE.tag_control_payload(payload)) {
        Ok(receivers) => debug!("broadcast {label} to {receivers} subscriber(s)"),
        Err(_) => warn!("broadcast {label} dropped: no websocket subscribers"),
    }
}

async fn configure_device_blacklist(
    blacklist: &SharedDeviceBlacklist,
    states: &'static SharedStates,
    tx: &broadcast::Sender<String>,
    devices: Vec<String>,
) {
    let normalized = normalize_device_blacklist(devices);
    let mut sorted_devices = normalized.iter().cloned().collect::<Vec<_>>();
    sorted_devices.sort();

    {
        let mut guard = blacklist.lock().expect("device blacklist mutex poisoned");
        *guard = normalized.clone();
    }

    let disconnected_devices = {
        let mut guard = states.lock().await;
        let ids_to_remove = guard
            .iter()
            .filter_map(|(id, st)| {
                normalize_device_blacklist_entry(&st.device_name)
                    .filter(|device_name| normalized.contains(device_name))
                    .map(|_| (*id, st.device_name.clone()))
            })
            .collect::<Vec<_>>();

        for (id, _) in &ids_to_remove {
            guard.remove(id);
        }

        ids_to_remove
            .into_iter()
            .map(|(_, device_name)| device_name)
            .collect::<Vec<_>>()
    };

    for device_name in disconnected_devices {
        let msg = json!({
            "type": "gamepad_disconnected",
            "device": device_name,
            "reason": "blacklisted",
        });
        send_broadcast(tx, msg.to_string(), "gamepad_disconnected(blacklisted)");
    }

    let msg = json!({
        "type": "device_blacklist_updated",
        "devices": sorted_devices,
    });
    send_broadcast(tx, msg.to_string(), "device_blacklist_updated");
}

async fn broadcast_gamepad_state_snapshots(
    states: &'static SharedStates,
    device_blacklist: &SharedDeviceBlacklist,
    tx: &broadcast::Sender<String>,
) {
    let snapshot = {
        let guard = states.lock().await;
        guard
            .values()
            .filter(|st| !is_device_blacklisted(device_blacklist, &st.device_name))
            .map(|st| (st.device_name.clone(), st.buttons.clone(), st.axes.clone()))
            .collect::<Vec<_>>()
    };

    for (device_name, buttons, axes) in snapshot {
        send_broadcast(
            tx,
            json!({
                "type": "gamepad_state",
                "device": device_name,
                "buttons": buttons,
                "axes": axes,
            })
            .to_string(),
            "gamepad_state(capture_released)",
        );
    }
}

fn configure_manual_hotkey(
    manual_hotkey: &SharedManualHotkey,
    tx: &broadcast::Sender<String>,
    enabled: bool,
    hotkey: &str,
) -> Result<bool, String> {
    let label = (enabled && !hotkey.trim().is_empty()).then(|| hotkey.trim().to_owned());
    let binding = label.as_deref().map(parse_manual_hotkey_binding).transpose()?;
    let release_payload = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        if guard.binding_label == label {
            return Ok(false);
        }
        let mut release_payload = None;
        if guard.active {
            guard.active = false;
            release_payload = Some(
                json!({
                    "type": "manual_hotkey_event",
                    "state": "released",
                })
                .to_string(),
            );
        }

        guard.binding = binding;
        guard.binding_label = label.clone();
        guard.status.configured_hotkey = label;
        guard.status.assigned_hotkey = None;
        let status_payload = manual_hotkey_status_payload(&guard).to_string();
        Ok::<_, String>((release_payload, status_payload))
    }?;

    if let Some(payload) = release_payload.0 {
        send_broadcast(tx, payload, "manual_hotkey_event(released)");
    }
    send_broadcast(tx, release_payload.1, "keyboard_listener_status");
    Ok(true)
}

fn app_hotkey_event_payload(id: &str, state: &str) -> String {
    json!({
        "type": "app_hotkey_event",
        "id": id,
        "state": state,
    })
    .to_string()
}

/// Replace the full set of app-level hotkeys. Any hotkey that fails to parse is
/// dropped (logged); previously-active hotkeys that disappear emit a final
/// `released` so the client never gets stuck thinking a combo is held.
fn configure_app_hotkeys(
    manual_hotkey: &SharedManualHotkey,
    tx: &broadcast::Sender<String>,
    hotkeys: Vec<AppHotkeyConfig>,
) -> bool {
    let released_ids = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");

        let mut new_map: HashMap<String, AppHotkeyEntry> = HashMap::with_capacity(hotkeys.len());
        for cfg in hotkeys {
            if cfg.id.trim().is_empty() {
                continue;
            }
            match parse_manual_hotkey_binding(&cfg.hotkey) {
                Ok(binding) => {
                    new_map.insert(
                        cfg.id,
                        AppHotkeyEntry {
                            binding,
                            #[cfg(target_os = "linux")]
                            hotkey: cfg.hotkey.trim().to_string(),
                            active: false,
                        },
                    );
                }
                Err(err) => warn!("ignoring app hotkey {}: {err}", cfg.id),
            }
        }

        let mut changed = guard.app_hotkeys.len() != new_map.len();
        let mut released_ids = Vec::new();
        for (id, old) in &guard.app_hotkeys {
            if let Some(next) = new_map.get_mut(id) {
                if next.binding == old.binding {
                    #[cfg(target_os = "linux")]
                    { changed |= old.hotkey != next.hotkey; }
                    next.active = old.active;
                    continue;
                }
            }
            changed = true;
            if old.active {
                released_ids.push(id.clone());
            }
        }
        if !changed {
            return false;
        }
        guard.app_hotkeys = new_map;
        released_ids
    };

    for id in released_ids {
        send_broadcast(
            tx,
            app_hotkey_event_payload(&id, "released"),
            "app_hotkey_event(released)",
        );
    }
    true
}

#[cfg(any(target_os = "linux", test))]
fn dispatch_hotkey_edge(
    state: &mut ManualHotkeyState,
    action_id: &str,
    active: bool,
) -> Result<Option<String>, String> {
    if action_id == MANUAL_HOTKEY_ACTION_ID {
        if state.binding.is_none() {
            return Err("manual show hotkey is not configured".to_string());
        }
        if state.active == active {
            return Ok(None);
        }
        state.active = active;
        return Ok(Some(
            json!({
                "type": "manual_hotkey_event",
                "state": if active { "pressed" } else { "released" },
            })
            .to_string(),
        ));
    }

    let entry = state
        .app_hotkeys
        .get_mut(action_id)
        .ok_or_else(|| format!("unknown or unconfigured hotkey action id: {action_id}"))?;
    if entry.active == active {
        return Ok(None);
    }
    entry.active = active;
    Ok(Some(app_hotkey_event_payload(
        action_id,
        if active { "pressed" } else { "released" },
    )))
}

#[cfg(target_os = "linux")]
#[derive(Clone, Debug, PartialEq, Eq)]
struct PortalShortcutBinding {
    portal_id: String,
    action_id: String,
    description: String,
    trigger: String,
}

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq, Eq)]
struct PortalShortcutBindings {
    bindings: Vec<PortalShortcutBinding>,
    skipped: Vec<String>,
}

#[cfg(target_os = "linux")]
fn portal_shortcut_bindings(state: &ManualHotkeyState) -> PortalShortcutBindings {
    let mut bindings = Vec::with_capacity(state.app_hotkeys.len() + 1);
    let mut skipped = Vec::new();
    if let Some(hotkey) = state.binding_label.as_deref() {
        match hotkey_to_portal_trigger(hotkey) {
            Ok(trigger) => bindings.push(PortalShortcutBinding {
                portal_id: MANUAL_PORTAL_SHORTCUT_ID.to_string(),
                action_id: MANUAL_HOTKEY_ACTION_ID.to_string(),
                description: "Show the GameSentenceMiner overlay".to_string(),
                trigger,
            }),
            Err(err) => skipped.push(format!("{MANUAL_HOTKEY_ACTION_ID} ({hotkey}): {err}")),
        }
    }
    for (id, entry) in &state.app_hotkeys {
        match hotkey_to_portal_trigger(&entry.hotkey) {
            Ok(trigger) => bindings.push(PortalShortcutBinding {
                portal_id: format!("{APP_PORTAL_SHORTCUT_PREFIX}{id}"),
                action_id: id.clone(),
                description: format!("GameSentenceMiner action: {id}"),
                trigger,
            }),
            Err(err) => skipped.push(format!("{id} ({}): {err}", entry.hotkey)),
        }
    }
    bindings.sort_by(|left, right| left.portal_id.cmp(&right.portal_id));
    skipped.sort();
    PortalShortcutBindings { bindings, skipped }
}

#[cfg(target_os = "linux")]
fn portal_action_id(shortcut_id: &str) -> Option<&str> {
    if shortcut_id == MANUAL_PORTAL_SHORTCUT_ID {
        Some(MANUAL_HOTKEY_ACTION_ID)
    } else {
        shortcut_id.strip_prefix(APP_PORTAL_SHORTCUT_PREFIX)
    }
}

#[cfg(target_os = "linux")]
fn handle_portal_hotkey_edge(
    tx: &broadcast::Sender<String>,
    manual_hotkey: &SharedManualHotkey,
    shortcut_id: &str,
    active: bool,
) {
    let Some(action_id) = portal_action_id(shortcut_id) else {
        warn!("ignoring unknown portal shortcut id: {shortcut_id}");
        return;
    };
    let payload = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        dispatch_hotkey_edge(&mut guard, action_id, active)
    };
    match payload {
        Ok(Some(payload)) => send_broadcast(tx, payload, "hotkey_event(portal)"),
        Ok(None) => {}
        Err(err) => debug!("ignoring stale portal shortcut {shortcut_id}: {err}"),
    }
}

/// Map an rdev key to a stable string identifier for the JavaScript client.
/// Returns `None` for unknown/unmappable keys so we can silently skip them.
fn foreground_window_id() -> Option<u64> {
    #[cfg(windows)]
    {
        Some(unsafe { winapi::um::winuser::GetForegroundWindow() } as usize as u64)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn rdev_key_to_string(key: &KeyboardKey) -> Option<&'static str> {
    Some(match key {
        // Letters
        KeyboardKey::KeyA => "KeyA",
        KeyboardKey::KeyB => "KeyB",
        KeyboardKey::KeyC => "KeyC",
        KeyboardKey::KeyD => "KeyD",
        KeyboardKey::KeyE => "KeyE",
        KeyboardKey::KeyF => "KeyF",
        KeyboardKey::KeyG => "KeyG",
        KeyboardKey::KeyH => "KeyH",
        KeyboardKey::KeyI => "KeyI",
        KeyboardKey::KeyJ => "KeyJ",
        KeyboardKey::KeyK => "KeyK",
        KeyboardKey::KeyL => "KeyL",
        KeyboardKey::KeyM => "KeyM",
        KeyboardKey::KeyN => "KeyN",
        KeyboardKey::KeyO => "KeyO",
        KeyboardKey::KeyP => "KeyP",
        KeyboardKey::KeyQ => "KeyQ",
        KeyboardKey::KeyR => "KeyR",
        KeyboardKey::KeyS => "KeyS",
        KeyboardKey::KeyT => "KeyT",
        KeyboardKey::KeyU => "KeyU",
        KeyboardKey::KeyV => "KeyV",
        KeyboardKey::KeyW => "KeyW",
        KeyboardKey::KeyX => "KeyX",
        KeyboardKey::KeyY => "KeyY",
        KeyboardKey::KeyZ => "KeyZ",
        // Digits
        KeyboardKey::Num0 => "Digit0",
        KeyboardKey::Num1 => "Digit1",
        KeyboardKey::Num2 => "Digit2",
        KeyboardKey::Num3 => "Digit3",
        KeyboardKey::Num4 => "Digit4",
        KeyboardKey::Num5 => "Digit5",
        KeyboardKey::Num6 => "Digit6",
        KeyboardKey::Num7 => "Digit7",
        KeyboardKey::Num8 => "Digit8",
        KeyboardKey::Num9 => "Digit9",
        // Function keys
        KeyboardKey::F1 => "F1",
        KeyboardKey::F2 => "F2",
        KeyboardKey::F3 => "F3",
        KeyboardKey::F4 => "F4",
        KeyboardKey::F5 => "F5",
        KeyboardKey::F6 => "F6",
        KeyboardKey::F7 => "F7",
        KeyboardKey::F8 => "F8",
        KeyboardKey::F9 => "F9",
        KeyboardKey::F10 => "F10",
        KeyboardKey::F11 => "F11",
        KeyboardKey::F12 => "F12",
        KeyboardKey::Unknown(124) => "F13",
        KeyboardKey::Unknown(125) => "F14",
        KeyboardKey::Unknown(126) => "F15",
        KeyboardKey::Unknown(127) => "F16",
        KeyboardKey::Unknown(128) => "F17",
        KeyboardKey::Unknown(129) => "F18",
        KeyboardKey::Unknown(130) => "F19",
        KeyboardKey::Unknown(131) => "F20",
        KeyboardKey::Unknown(132) => "F21",
        KeyboardKey::Unknown(133) => "F22",
        KeyboardKey::Unknown(134) => "F23",
        KeyboardKey::Unknown(135) => "F24",
        // Arrow keys
        KeyboardKey::UpArrow => "ArrowUp",
        KeyboardKey::DownArrow => "ArrowDown",
        KeyboardKey::LeftArrow => "ArrowLeft",
        KeyboardKey::RightArrow => "ArrowRight",
        // Navigation
        KeyboardKey::Home => "Home",
        KeyboardKey::End => "End",
        KeyboardKey::PageUp => "PageUp",
        KeyboardKey::PageDown => "PageDown",
        KeyboardKey::Insert => "Insert",
        // Whitespace / control
        KeyboardKey::Space => "Space",
        KeyboardKey::Return => "Enter",
        KeyboardKey::Escape => "Escape",
        KeyboardKey::Backspace => "Backspace",
        KeyboardKey::Delete => "Delete",
        KeyboardKey::Tab => "Tab",
        // Modifiers (reported individually so the client can track them)
        KeyboardKey::ShiftLeft => "ShiftLeft",
        KeyboardKey::ShiftRight => "ShiftRight",
        KeyboardKey::ControlLeft => "ControlLeft",
        KeyboardKey::ControlRight => "ControlRight",
        KeyboardKey::Alt => "AltLeft",
        KeyboardKey::AltGr => "AltRight",
        KeyboardKey::MetaLeft => "MetaLeft",
        KeyboardKey::MetaRight => "MetaRight",
        // Symbols
        KeyboardKey::Minus => "Minus",
        KeyboardKey::Equal => "Equal",
        KeyboardKey::LeftBracket => "BracketLeft",
        KeyboardKey::RightBracket => "BracketRight",
        KeyboardKey::BackSlash => "Backslash",
        KeyboardKey::SemiColon => "Semicolon",
        KeyboardKey::Quote => "Quote",
        KeyboardKey::Comma => "Comma",
        KeyboardKey::Dot => "Period",
        KeyboardKey::Slash => "Slash",
        KeyboardKey::BackQuote => "Backquote",
        KeyboardKey::CapsLock => "CapsLock",
        _ => return None,
    })
}

fn rdev_button_to_string(button: &MouseButton) -> Option<&'static str> {
    match button {
        // Windows low-level XBUTTON1/XBUTTON2 and rdev's Windows backend use
        // 1/2 for the browser back/forward buttons respectively.
        MouseButton::Unknown(1) => Some("Mouse4"),
        MouseButton::Unknown(2) => Some("Mouse5"),
        _ => None,
    }
}

fn handle_manual_keyboard_event(
    tx: &broadcast::Sender<String>,
    manual_hotkey: &SharedManualHotkey,
    features: &FeatureRegistry,
    pressed_keys: &mut HashSet<KeyboardKey>,
    pressed_mouse_buttons: &mut HashSet<MouseButton>,
    event: KeyboardEvent,
) {
    if !features.is_enabled(ServiceFeature::Keyboard) {
        pressed_keys.clear();
        pressed_mouse_buttons.clear();
        return;
    }

    let (input_name, is_mouse, pressed, is_transition) = match event.event_type {
        KeyboardEventType::KeyPress(key) => {
            let is_transition = pressed_keys.insert(key);
            (rdev_key_to_string(&key), false, true, is_transition)
        }
        KeyboardEventType::KeyRelease(key) => {
            let is_transition = pressed_keys.remove(&key);
            (rdev_key_to_string(&key), false, false, is_transition)
        }
        KeyboardEventType::ButtonPress(button) => {
            let is_transition = pressed_mouse_buttons.insert(button);
            (rdev_button_to_string(&button), true, true, is_transition)
        }
        KeyboardEventType::ButtonRelease(button) => {
            let is_transition = pressed_mouse_buttons.remove(&button);
            (rdev_button_to_string(&button), true, false, is_transition)
        }
        _ => return,
    };

    // ── Broadcast allowlisted keyboard/mouse events ──
    // The global hook necessarily sees every input (so modifier-only hotkeys can
    // work), but we only transmit inputs the overlay actually reacts to — never
    // arbitrary text the user types. This keeps the server from being, or looking
    // like, a network keylogger.
    if is_transition {
        if let Some(key_name) = input_name {
            let should_emit = {
                let guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
                should_broadcast_key(&guard, key_name)
            };
            if should_emit {
                let mods = pressed_modifiers(pressed_keys);
                let payload = json!({
                    "type": if is_mouse { "mouse_event" } else { "keyboard_event" },
                    "key": key_name,
                    "pressed": pressed,
                    "foreground_window": foreground_window_id(),
                    "modifiers": {
                        "ctrl": mods.ctrl,
                        "alt": mods.alt,
                        "shift": mods.shift,
                        "meta": mods.cmd,
                    },
                })
                .to_string();
                send_broadcast(
                    tx,
                    payload,
                    if is_mouse {
                        "mouse_event"
                    } else {
                        "keyboard_event"
                    },
                );
            }
        }
    }

    // ── App-level hotkeys (route-all mode) ──
    // Independent of the manual show-hotkey: recompute each binding against the
    // current pressed set and broadcast only edge transitions.
    let app_events = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        let mut events = Vec::new();
        for (id, entry) in guard.app_hotkeys.iter_mut() {
            let next_active = manual_hotkey_binding_active_with_mouse(
                &entry.binding,
                pressed_keys,
                pressed_mouse_buttons,
            );
            if next_active != entry.active {
                entry.active = next_active;
                events.push((id.clone(), next_active));
            }
        }
        events
    };
    for (id, active) in app_events {
        send_broadcast(
            tx,
            app_hotkey_event_payload(&id, if active { "pressed" } else { "released" }),
            "app_hotkey_event",
        );
    }

    // ── Existing manual hotkey logic (unchanged) ──
    let maybe_payload = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        let Some(binding) = guard.binding.as_ref() else {
            guard.active = false;
            return;
        };

        let next_active =
            manual_hotkey_binding_active_with_mouse(binding, pressed_keys, pressed_mouse_buttons);
        if next_active == guard.active {
            return;
        }

        guard.active = next_active;
        Some(
            json!({
                "type": "manual_hotkey_event",
                "state": if next_active { "pressed" } else { "released" },
            })
            .to_string(),
        )
    };

    if let Some(payload) = maybe_payload {
        send_broadcast(tx, payload, "manual_hotkey_event");
    }
}

async fn analyze_with_sudachi(
    language: &Language,
    text: &str,
    furigana: bool,
) -> (Vec<Value>, Option<String>) {
    match language
        .execute(LanguageRequest::Analyze {
            text: text.to_string(),
            furigana,
        })
        .await
    {
        Ok(Value::Array(values)) => (values, None),
        Ok(_) => (Vec::new(), Some("Invalid GSM language service response".into())),
        Err(error) => (Vec::new(), Some(error)),
    }
}

async fn sudachi_status(language: &Language, request: LanguageRequest, kind: &str) -> Value {
    language.execute(request).await.unwrap_or_else(|error| {
        json!({"type": kind, "state": "error", "error": error})
    })
}

// ------------------------------ Websocket ------------------------------------

fn service_info_payload(features: &FeatureRegistry) -> Value {
    json!({
        "type": "service_info",
        "service": "gsm_input_service",
        "protocolVersion": PROTOCOL_VERSION,
        "vocabularyProtocol": 1,
        "features": features.snapshot(),
    })
}

fn feature_status_payload(features: &FeatureRegistry) -> Value {
    json!({
        "type": "service_features_changed",
        "features": features.snapshot(),
    })
}

async fn execute_vocabulary_request(
    request: Value,
    language: &Language,
    features: &FeatureRegistry,
) -> Result<Value, String> {
    let request: VocabularyRequest = serde_json::from_value(request)
        .map_err(|_| "Invalid local vocabulary request".to_string())?;
    if request.requires_dictionary() && !features.is_enabled(ServiceFeature::Sudachi) {
        request.validate()?;
        return Err("Enable the sudachi service feature before parsing".into());
    }
    language.execute(LanguageRequest::Vocabulary { request }).await
}

#[derive(Clone)]
struct SocketServices {
    tx: broadcast::Sender<String>,
    states: &'static SharedStates,
    device_blacklist: SharedDeviceBlacklist,
    language: &'static Language,
    manual_hotkey: SharedManualHotkey,
    features: FeatureRegistry,
    portal_rebind: Option<mpsc::UnboundedSender<()>>,
}

async fn handle_socket(
    peer: SocketAddr,
    stream: TcpStream,
    mut rx: broadcast::Receiver<String>,
    services: SocketServices,
) {
    let SocketServices {
        tx,
        states,
        device_blacklist,
        language,
        manual_hotkey,
        features,
        portal_rebind,
    } = services;
    // Vocabulary is a local desktop API. Websites may connect to localhost;
    // their browser-supplied Origin must not expose the persisted account data.
    let mut browser_origin = false;
    #[allow(
        clippy::result_large_err,
        reason = "Tungstenite requires its HTTP response error type for handshake callbacks"
    )]
    let ws = match accept_hdr_async(stream, |request: &Request, response| {
        browser_origin = request.headers().contains_key("origin");
        Ok(response)
    })
    .await
    {
        Ok(ws) => ws,
        Err(e) => {
            warn!("ws accept error from {peer}: {e}");
            return;
        }
    };

    debug!("client connected: {peer}");

    let (mut ws_sink, mut ws_stream) = ws.split();

    if ws_sink
        .send(Message::Text(service_info_payload(&features).to_string()))
        .await
        .is_err()
    {
        info!("client {peer} disconnected during service info snapshot");
        return;
    }

    // Immediately send current state snapshot.
    // Clone data first so we don't hold the mutex while awaiting socket writes.
    let snapshot = {
        let guard = states.lock().await;
        guard
            .values()
            .filter(|st| !is_device_blacklisted(&device_blacklist, &st.device_name))
            .map(|st| (st.device_name.clone(), st.buttons.clone(), st.axes.clone()))
            .collect::<Vec<_>>()
    };
    for (device_name, buttons, axes) in snapshot {
        let msg = json!({
            "type": "gamepad_connected",
            "device": device_name,
            "state": {
                "buttons": buttons,
                "axes": axes,
            }
        });
        if ws_sink.send(Message::Text(msg.to_string())).await.is_err() {
            info!("client {peer} disconnected during initial snapshot");
            return;
        }
    }

    let blacklist_message = device_blacklist_payload(&device_blacklist).to_string();
    if ws_sink
        .send(Message::Text(blacklist_message))
        .await
        .is_err()
    {
        info!("client {peer} disconnected during device blacklist snapshot");
        return;
    }

    let manual_status_message = {
        let guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        manual_hotkey_status_payload(&guard).to_string()
    };
    if ws_sink
        .send(Message::Text(manual_status_message))
        .await
        .is_err()
    {
        info!("client {peer} disconnected during manual hotkey status snapshot");
        return;
    }

    // Tracks whether this connection turned on capture-all (settings recording a
    // binding) so we can force it back off if the client disconnects mid-capture
    // and never sends the "off" message — otherwise the server could be left
    // broadcasting every keystroke.
    let mut enabled_capture_all = false;
    let feature_client_id = features.register_client();
    let (reply_tx, mut reply_rx) = mpsc::channel::<String>(128);

    loop {
        tokio::select! {
            // Async analysis/vocabulary replies to this client
            Some(reply) = reply_rx.recv() => {
                if ws_sink.send(Message::Text(reply)).await.is_err() {
                    break;
                }
            }

            // Server broadcast to this client
            b = rx.recv() => {
                match b {
                    Ok(text) => {
                        if GAMEPAD_CAPTURE.should_route(feature_client_id, &text)
                            && ws_sink.send(Message::Text(text)).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        warn!("client {peer} lagged; dropped {n} messages");
                    }
                    Err(_) => break,
                }
            }

            // Client -> server
            m = ws_stream.next() => {
                match m {
                    Some(Ok(Message::Text(text))) => {
                        let parsed: Result<ClientMsg, _> = serde_json::from_str(&text);
                        match parsed {
                            Ok(ClientMsg::LocalVocabulary { request_id, request }) => {
                                let reply_tx = reply_tx.clone();
                                let features = features.clone();
                                let local_ok = !browser_origin && peer.ip().is_loopback();
                                tokio::spawn(async move {
                                    let result = if !local_ok {
                                        Err("Vocabulary requests require a local desktop connection".into())
                                    } else {
                                        execute_vocabulary_request(request, language, &features).await
                                    };
                                    let response = match result {
                                        Ok(result) => json!({"type": "local_vocabulary", "requestId": request_id, "result": result}),
                                        Err(error) => json!({"type": "local_vocabulary", "requestId": request_id, "error": error}),
                                    };
                                    let _ = reply_tx.send(response.to_string()).await;
                                });
                            }
                            Ok(ClientMsg::Ping) => {
                                let _ = ws_sink.send(Message::Text(json!({"type":"pong"}).to_string())).await;
                            }
                            Ok(ClientMsg::GetServiceInfo) => {
                                if ws_sink
                                    .send(Message::Text(service_info_payload(&features).to_string()))
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            Ok(ClientMsg::GetState) => {
                                let snapshot = {
                                    let guard = states.lock().await;
                                    guard
                                        .values()
                                        .filter(|st| !is_device_blacklisted(&device_blacklist, &st.device_name))
                                        .map(|st| (st.device_name.clone(), st.buttons.clone(), st.axes.clone()))
                                        .collect::<Vec<_>>()
                                };

                                for (device_name, buttons, axes) in snapshot {
                                    let msg = json!({
                                        "type": "gamepad_state",
                                        "device": device_name,
                                        "buttons": buttons,
                                        "axes": axes,
                                    });
                                    if ws_sink.send(Message::Text(msg.to_string())).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            Ok(ClientMsg::ConfigureGamepadCapture { enabled }) => {
                                let released = if enabled {
                                    GAMEPAD_CAPTURE.acquire(feature_client_id);
                                    false
                                } else {
                                    GAMEPAD_CAPTURE.release(feature_client_id)
                                };
                                let payload = json!({
                                    "type": "gamepad_capture_changed",
                                    "active": GAMEPAD_CAPTURE.is_active(),
                                    "owned": GAMEPAD_CAPTURE.is_owner(feature_client_id),
                                });
                                if ws_sink.send(Message::Text(payload.to_string())).await.is_err() {
                                    break;
                                }
                                if released {
                                    broadcast_gamepad_state_snapshots(
                                        states,
                                        &device_blacklist,
                                        &tx,
                                    )
                                    .await;
                                }
                            }
                            Ok(ClientMsg::ConfigureFeatures { features: requested }) => {
                                let keyboard_was_enabled =
                                    features.is_enabled(ServiceFeature::Keyboard);
                                let requested = requested
                                    .iter()
                                    .filter_map(|feature| ServiceFeature::parse(feature))
                                    .collect::<Vec<_>>();
                                features.set_client_features(feature_client_id, requested);
                                send_broadcast(
                                    &tx,
                                    feature_status_payload(&features).to_string(),
                                    "service_features_changed",
                                );
                                if keyboard_was_enabled
                                    != features.is_enabled(ServiceFeature::Keyboard)
                                {
                                    if let Some(rebind) = &portal_rebind {
                                        let _ = rebind.send(());
                                    }
                                }
                            }
                            Ok(ClientMsg::SudachiStatus) => {
                                let payload = sudachi_status(language, LanguageRequest::Status, "sudachi_status").await;
                                if ws_sink.send(Message::Text(payload.to_string())).await.is_err() { break; }
                            }
                            Ok(ClientMsg::PrepareSudachi { dictionary }) => {
                                if browser_origin {
                                    let payload = json!({"type": "sudachi_status", "state": "error", "error": "Use GSM Japanese dictionary setup to install dictionaries."});
                                    if ws_sink.send(Message::Text(payload.to_string())).await.is_err() { break; }
                                    continue;
                                }
                                let payload = sudachi_status(language, LanguageRequest::Prepare { dictionary }, "sudachi_status").await;
                                let mut changed = payload.clone();
                                changed["type"] = json!("sudachi_dictionary_changed");
                                let _ = tx.send(changed.to_string());
                                if ws_sink.send(Message::Text(payload.to_string())).await.is_err() { break; }
                            }
                            Ok(ClientMsg::ConfigureSudachi { dictionary }) => {
                                let payload = sudachi_status(language, LanguageRequest::Configure { dictionary }, "sudachi_configuration").await;
                                if ws_sink.send(Message::Text(payload.to_string())).await.is_err() { break; }
                            }
                            Ok(ClientMsg::ConfigureDeviceBlacklist { devices }) => {
                                configure_device_blacklist(&device_blacklist, states, &tx, devices).await;
                            }
                            Ok(ClientMsg::ConfigureManualHotkey { enabled, hotkey }) => {
                                let result = configure_manual_hotkey(
                                    &manual_hotkey,
                                    &tx,
                                    enabled,
                                    &hotkey,
                                );
                                if matches!(result, Ok(true)) {
                                    if let Some(rebind) = &portal_rebind {
                                        let _ = rebind.send(());
                                    }
                                }
                                if let Err(err) = result {
                                    let payload = json!({
                                        "type": "keyboard_listener_status",
                                        "available": false,
                                        "error": err,
                                        "configuredHotkey": Value::Null,
                                    });
                                    if ws_sink
                                        .send(Message::Text(payload.to_string()))
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                            Ok(ClientMsg::ConfigureKeyboardCapture { keys, capture_all }) => {
                                let mut guard =
                                    manual_hotkey.lock().expect("manual hotkey mutex poisoned");
                                if let Some(keys) = keys {
                                    guard.capture_keys = keys.into_iter().collect();
                                }
                                if let Some(capture_all) = capture_all {
                                    guard.capture_all = capture_all;
                                    enabled_capture_all = capture_all;
                                }
                            }
                            Ok(ClientMsg::ConfigureKeyboardSubscription { keys }) => {
                                manual_hotkey.lock().expect("manual hotkey mutex poisoned")
                                    .capture_subscriptions.insert(feature_client_id, keys.into_iter().take(64).collect());
                            }
                            Ok(ClientMsg::ConfigureAppHotkeys { hotkeys }) => {
                                if configure_app_hotkeys(&manual_hotkey, &tx, hotkeys) {
                                    if let Some(rebind) = &portal_rebind {
                                        let _ = rebind.send(());
                                    }
                                }
                            }
                            Ok(ClientMsg::Tokenize {
                                text,
                                block_index,
                                request_id,
                                backend,
                                _dictionary: _,
                            }) => {
                                let selected_backend =
                                    ServerTokenizerBackend::from_value(backend.as_deref());
                                let feature_disabled =
                                    !features.is_enabled(selected_backend.service_feature());
                                let reply_tx = reply_tx.clone();
                                tokio::spawn(async move {
                                    let (tokens, analysis_error) = if feature_disabled {
                                        (Vec::new(), Some("Sudachi is not enabled. Open Japanese dictionary setup and retry.".to_string()))
                                    } else {
                                        analyze_with_sudachi(language, &text, false).await
                                    };
                                    let sudachi_available = analysis_error.is_none();

                                    let mut msg = json!({
                                        "type": "tokens",
                                        "blockIndex": block_index,
                                        "text": text,
                                        "tokens": tokens,
                                        "tokenSource": selected_backend.token_source(),
                                        "error": analysis_error,
                                        "setupRequired": !sudachi_available,
                                        "sudachiAvailable": sudachi_available,
                                        "featureDisabled": feature_disabled,
                                        "yomitanApiAvailable": false,
                                    });
                                    if let Some(req_id) = request_id {
                                        msg["requestId"] = req_id;
                                    }
                                    let _ = reply_tx.send(msg.to_string()).await;
                                });
                            }
                            Ok(ClientMsg::GetFurigana {
                                text,
                                line_index,
                                request_id,
                                backend,
                                _dictionary: _,
                            }) => {
                                let selected_backend =
                                    ServerTokenizerBackend::from_value(backend.as_deref());
                                let feature_disabled =
                                    !features.is_enabled(selected_backend.service_feature());
                                let reply_tx = reply_tx.clone();
                                tokio::spawn(async move {
                                    let (segments, analysis_error) = if feature_disabled {
                                        (Vec::new(), Some("Sudachi is not enabled. Open Japanese dictionary setup and retry.".to_string()))
                                    } else {
                                        analyze_with_sudachi(language, &text, true).await
                                    };
                                    let sudachi_available = analysis_error.is_none();

                                    let mut msg = json!({
                                        "type": "furigana",
                                        "lineIndex": line_index,
                                        "text": text,
                                        "segments": segments,
                                        "error": analysis_error,
                                        "setupRequired": !sudachi_available,
                                        "sudachiAvailable": sudachi_available,
                                        "featureDisabled": feature_disabled,
                                        "yomitanApiAvailable": false,
                                    });
                                    if let Some(req_id) = request_id {
                                        msg["requestId"] = req_id;
                                    }

                                    let _ = reply_tx.send(msg.to_string()).await;
                                });
                            }
                            _ => {
                                // ignore unknown messages
                            }
                        }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        let _ = ws_sink.send(Message::Pong(Vec::new())).await;
                    }
                    Some(Ok(Message::Close(_))) => break,
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        warn!("client {peer} ws error: {e}");
                        break;
                    }
                    None => break,
                }
            }
        }
    }

    manual_hotkey
        .lock()
        .expect("manual hotkey mutex poisoned")
        .capture_subscriptions
        .remove(&feature_client_id);
    // Fail safe: if this connection left capture-all on, turn it back off so a
    // crashed/closed settings window can't leave the server broadcasting all keys.
    if enabled_capture_all {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        guard.capture_all = false;
    }

    if GAMEPAD_CAPTURE.release(feature_client_id) {
        broadcast_gamepad_state_snapshots(states, &device_blacklist, &tx).await;
    }

    let keyboard_was_enabled = features.is_enabled(ServiceFeature::Keyboard);
    features.release_client(feature_client_id);
    if keyboard_was_enabled != features.is_enabled(ServiceFeature::Keyboard) {
        if let Some(rebind) = &portal_rebind {
            let _ = rebind.send(());
        }
    }
    send_broadcast(
        &tx,
        feature_status_payload(&features).to_string(),
        "service_features_changed(disconnect)",
    );

    debug!("client disconnected: {peer}");
}

async fn websocket_server(listener: TcpListener, services: SocketServices) {
    let bound_addr = listener
        .local_addr()
        .expect("listener must have a local socket address");
    info!("server running at ws://{bound_addr}");

    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(v) => v,
            Err(e) => {
                error!("accept error: {e}");
                continue;
            }
        };

        let rx = services.tx.subscribe();
        tokio::spawn(handle_socket(peer, stream, rx, services.clone()));
    }
}

/// Emits the endpoint only after the listener has bound successfully. The
/// Electron parent consumes this one-line protocol before launching overlay
/// children, so they all receive the same dynamically assigned port.
fn input_server_ready_message(bound_addr: SocketAddr) -> String {
    format!(
        "GSM_INPUT_SERVER_READY:{}",
        json!({
            "host": bound_addr.ip().to_string(),
            "port": bound_addr.port(),
        })
    )
}

fn emit_input_server_ready(bound_addr: SocketAddr) {
    let message = input_server_ready_message(bound_addr);
    let mut stdout = std::io::stdout().lock();
    if let Err(err) = writeln!(stdout, "{message}").and_then(|_| stdout.flush()) {
        error!("failed to announce input server endpoint: {err}");
    }
}

// ------------------------------ Input loops ----------------------------------

/// Runs on a dedicated OS thread because Gilrs isn't Send.
fn gilrs_input_thread(
    tx: broadcast::Sender<String>,
    states: &'static SharedStates,
    device_blacklist: SharedDeviceBlacklist,
    cfg: Config,
    axis_changed: Option<Arc<Notify>>,
) {
    let mut gilrs = match Gilrs::new() {
        Ok(g) => g,
        Err(e) => {
            error!("Failed to initialize gilrs: {e}");
            return;
        }
    };

    info!("gilrs initialized; waiting for gamepad input...");

    // Pre-populate any already-connected pads.
    // IMPORTANT: don't hold a non-Send iterator across async awaits (we're on a thread anyway).
    let connected: Vec<(usize, String)> = gilrs
        .gamepads()
        .filter(|(_, gp)| gp.is_connected())
        .map(|(id, gp)| (id.into(), gp.name().to_string()))
        .collect();

    // Use blocking_lock() since we're on a plain thread.
    for (id, name) in connected {
        if is_device_blacklisted(&device_blacklist, &name) {
            info!("gamepad ignored at startup by device blacklist: {name}");
            continue;
        }

        let mut guard = states.blocking_lock();
        if let std::collections::hash_map::Entry::Vacant(entry) = guard.entry(id) {
            entry.insert(GamepadState::new(name.clone()));
            drop(guard);

            let msg = json!({
                "type": "gamepad_connected",
                "device": name,
            });
            send_broadcast(&tx, msg.to_string(), "gamepad_connected(startup)");
            info!("gamepad detected at startup: {name}");
        }
    }

    loop {
        while let Some(Event { id, event, .. }) = gilrs.next_event_blocking(None) {
            let now = Instant::now();
            let device_name = gilrs.gamepad(id).name().to_string();
            let id = usize::from(id);

            if is_device_blacklisted(&device_blacklist, &device_name) {
                let removed_state = {
                    let mut guard = states.blocking_lock();
                    guard.remove(&id).is_some()
                };
                if removed_state {
                    let msg = json!({
                        "type": "gamepad_disconnected",
                        "device": device_name,
                        "reason": "blacklisted",
                    });
                    send_broadcast(
                        &tx,
                        msg.to_string(),
                        "gamepad_disconnected(blacklisted_event)",
                    );
                }
                continue;
            }

            // Ensure state exists
            {
                let mut guard = states.blocking_lock();
                guard
                    .entry(id)
                    .or_insert_with(|| GamepadState::new(device_name.clone()));
            }

            match event {
                EventType::Connected => {
                    let mut guard = states.blocking_lock();
                    guard.insert(id, GamepadState::new(device_name.clone()));
                    drop(guard);

                    let msg = json!({
                        "type": "gamepad_connected",
                        "device": device_name,
                    });
                    send_broadcast(&tx, msg.to_string(), "gamepad_connected");
                    info!("gamepad connected: {device_name}");
                }

                EventType::Disconnected => {
                    let mut guard = states.blocking_lock();
                    // Don't send stale pressed buttons to clients joining after
                    // unplug, or retain them when gilrs reuses the device ID.
                    guard.remove(&id);
                    drop(guard);
                    let msg = json!({
                        "type": "gamepad_disconnected",
                        "device": device_name,
                    });
                    send_broadcast(&tx, msg.to_string(), "gamepad_disconnected");
                    info!("gamepad disconnected: {device_name}");
                }

                EventType::ButtonPressed(btn, native) | EventType::ButtonReleased(btn, native) => {
                    if let Some(code) = map_button(btn) {
                        let pressed = matches!(event, EventType::ButtonPressed(_, _));

                        let mut guard = states.blocking_lock();
                        if let Some(st) = guard.get_mut(&id) {
                            st.device_name = device_name.clone();

                            if matches!(code, ButtonCode::LT | ButtonCode::RT) {
                                let axis_name = if matches!(code, ButtonCode::LT) {
                                    "lt"
                                } else {
                                    "rt"
                                };
                                st.axes
                                    .insert(axis_name.to_string(), if pressed { 1.0 } else { 0.0 });
                            }

                            let old = *st.buttons.get(&(code as u64)).unwrap_or(&false);
                            if old != pressed {
                                st.buttons.insert(code as u64, pressed);

                                let mut msg = json!({
                                    "type": "button",
                                    "device": st.device_name,
                                    "button": code as u64,
                                    "pressed": pressed,
                                    "name": format!("{:?}", code),
                                });
                                if matches!(code, ButtonCode::LT | ButtonCode::RT) {
                                    msg["value"] = json!(if pressed { 1.0 } else { 0.0 });
                                }
                                drop(guard);
                                send_broadcast(&tx, msg.to_string(), "button");
                                info!("button event: device={device_name} button={code:?} pressed={pressed}");
                            }
                        }
                    } else {
                        let pressed = matches!(event, EventType::ButtonPressed(_, _));
                        let outgoing = states.blocking_lock().get_mut(&id).and_then(|st| {
                            raw_gamepad::button_event(st, native.into_u32(), pressed)
                        });
                        if let Some(msg) = outgoing {
                            send_broadcast(&tx, msg, "button(raw)");
                        }
                    }
                }

                EventType::ButtonChanged(btn, value, native) => {
                    if let Some(code) = map_button(btn) {
                        let pressed = if matches!(code, ButtonCode::LT | ButtonCode::RT) {
                            value > cfg.trigger_threshold
                        } else {
                            digital_pressed(value)
                        };

                        let mut guard = states.blocking_lock();
                        if let Some(st) = guard.get_mut(&id) {
                            st.device_name = device_name.clone();

                            if matches!(code, ButtonCode::LT | ButtonCode::RT) {
                                let axis_name = if matches!(code, ButtonCode::LT) {
                                    "lt"
                                } else {
                                    "rt"
                                };
                                let trigger_value = normalize_trigger(value);
                                st.axes.insert(axis_name.to_string(), trigger_value);
                            }

                            let old = *st.buttons.get(&(code as u64)).unwrap_or(&false);
                            if old != pressed {
                                st.buttons.insert(code as u64, pressed);

                                let mut msg = json!({
                                    "type": "button",
                                    "device": st.device_name,
                                    "button": code as u64,
                                    "pressed": pressed,
                                    "name": format!("{:?}", code),
                                });
                                if matches!(code, ButtonCode::LT | ButtonCode::RT) {
                                    msg["value"] = json!(normalize_trigger(value));
                                }
                                drop(guard);
                                send_broadcast(&tx, msg.to_string(), "button(analog)");
                                info!(
                                    "button event (analog): device={device_name} button={code:?} pressed={pressed} value={value:.3}"
                                );
                            }
                        }
                    } else {
                        let outgoing = states.blocking_lock().get_mut(&id).and_then(|st| {
                            raw_gamepad::button_event(st, native.into_u32(), digital_pressed(value))
                        });
                        if let Some(msg) = outgoing {
                            send_broadcast(&tx, msg, "button(raw)");
                        }
                    }
                }

                EventType::AxisChanged(ax, raw, native) => {
                    if matches!(ax, Axis::DPadX | Axis::DPadY) {
                        let mut guard = states.blocking_lock();
                        let mut outgoing: Vec<String> = Vec::new();

                        if let Some(st) = guard.get_mut(&id) {
                            st.device_name = device_name.clone();

                            let dpad_updates: [(ButtonCode, bool, &str); 2] = match ax {
                                Axis::DPadX => [
                                    (ButtonCode::DpadLeft, raw < -0.5, "DPAD_LEFT"),
                                    (ButtonCode::DpadRight, raw > 0.5, "DPAD_RIGHT"),
                                ],
                                Axis::DPadY => [
                                    (ButtonCode::DpadUp, raw < -0.5, "DPAD_UP"),
                                    (ButtonCode::DpadDown, raw > 0.5, "DPAD_DOWN"),
                                ],
                                _ => unreachable!(),
                            };

                            for (code, pressed, name) in dpad_updates {
                                let old = *st.buttons.get(&(code as u64)).unwrap_or(&false);
                                if old != pressed {
                                    st.buttons.insert(code as u64, pressed);
                                    outgoing.push(
                                        json!({
                                            "type": "button",
                                            "device": st.device_name,
                                            "button": code as u64,
                                            "pressed": pressed,
                                            "name": name,
                                        })
                                        .to_string(),
                                    );
                                }
                            }
                        }
                        drop(guard);
                        for msg in outgoing {
                            send_broadcast(&tx, msg, "button(dpad_axis)");
                        }
                        continue;
                    }

                    if let Some(name) = axis_name(ax) {
                        let mut guard = states.blocking_lock();
                        if let Some(st) = guard.get_mut(&id) {
                            st.device_name = device_name.clone();

                            let value = match name {
                                "lt" | "rt" => normalize_trigger(raw),
                                _ => normalize_stick(raw, cfg.deadzone),
                            };

                            st.axes.insert(name.to_string(), value);

                            // Triggers also act like buttons past threshold
                            if name == "lt" {
                                let lt_pressed = value > cfg.trigger_threshold;
                                let old =
                                    *st.buttons.get(&(ButtonCode::LT as u64)).unwrap_or(&false);
                                if old != lt_pressed {
                                    st.buttons.insert(ButtonCode::LT as u64, lt_pressed);

                                    let msg = json!({
                                        "type": "button",
                                        "device": st.device_name,
                                        "button": ButtonCode::LT as u64,
                                        "pressed": lt_pressed,
                                        "name": "LT",
                                        "value": value,
                                    });
                                    drop(guard);
                                    send_broadcast(&tx, msg.to_string(), "button(trigger_lt)");
                                    info!("button event: device={device_name} button=LT pressed={lt_pressed} value={value:.3}");
                                    continue;
                                }
                            } else if name == "rt" {
                                let rt_pressed = value > cfg.trigger_threshold;
                                let old =
                                    *st.buttons.get(&(ButtonCode::RT as u64)).unwrap_or(&false);
                                if old != rt_pressed {
                                    st.buttons.insert(ButtonCode::RT as u64, rt_pressed);

                                    let msg = json!({
                                        "type": "button",
                                        "device": st.device_name,
                                        "button": ButtonCode::RT as u64,
                                        "pressed": rt_pressed,
                                        "name": "RT",
                                        "value": value,
                                    });
                                    drop(guard);
                                    send_broadcast(&tx, msg.to_string(), "button(trigger_rt)");
                                    info!("button event: device={device_name} button=RT pressed={rt_pressed} value={value:.3}");
                                    continue;
                                }
                            }

                            if should_send_axis(st, name, value, &cfg, now) {
                                let msg = json!({
                                    "type": "axis",
                                    "device": st.device_name,
                                    "axis": name,
                                    "value": value,
                                });
                                drop(guard);
                                send_broadcast(&tx, msg.to_string(), "axis");
                                debug!(
                                    "axis event: device={device_name} axis={name} value={value:.3}"
                                );
                            }
                        }
                    } else {
                        let outgoing = states
                            .blocking_lock()
                            .get_mut(&id)
                            .map(|st| {
                                raw_gamepad::axis_events(st, native.into_u32(), raw, &cfg, now)
                            })
                            .unwrap_or_default();
                        for msg in outgoing {
                            send_broadcast(&tx, msg, "axis(raw)");
                        }
                    }
                    if let Some(changed) = &axis_changed {
                        changed.notify_one();
                    }
                }

                other => {
                    debug!("ignored event from {device_name}: {other:?}");
                }
            }
        }

        // A backend error can interrupt the blocking wait.
        thread::sleep(Duration::from_millis(100));
    }
}

async fn axis_repeat_loop(
    tx: broadcast::Sender<String>,
    states: &SharedStates,
    device_blacklist: SharedDeviceBlacklist,
    cfg: Config,
    axis_changed: Option<Arc<Notify>>,
) {
    let stick_axes = ["left_x", "left_y", "right_x", "right_y"];

    loop {
        let now = Instant::now();
        let mut held = false;

        {
            let mut guard = states.lock().await;
            for st in guard.values_mut() {
                if !st.connected || is_device_blacklisted(&device_blacklist, &st.device_name) {
                    continue;
                }

                for axis in stick_axes {
                    let value = *st.axes.get(axis).unwrap_or(&0.0);

                    // Only rebroadcast if held away from 0
                    if value.abs() < cfg.deadzone {
                        continue;
                    }
                    held = true;
                    if should_send_axis(st, axis, value, &cfg, now) {
                        let msg = json!({
                            "type": "axis",
                            "device": st.device_name,
                            "axis": axis,
                            "value": value,
                        });
                        send_broadcast(&tx, msg.to_string(), "axis_repeat");
                    }
                }
            }
        }

        if let Some(changed) = axis_changed.as_ref().filter(|_| !held) {
            changed.notified().await;
        } else {
            time::sleep(cfg.axis_hold_repeat_interval).await;
        }
    }
}

#[cfg(target_os = "linux")]
fn portal_app_id_candidates(env_app_id: Option<String>) -> Vec<String> {
    let mut candidates = env_app_id
        .map(|value| value.trim().trim_end_matches(".desktop").to_string())
        .filter(|value| !value.is_empty())
        .into_iter()
        .chain([
            "com.beangate.gamesentenceminer".to_owned(),
            "gamesentenceminer".to_owned(),
        ])
        .collect::<Vec<_>>();
    candidates.dedup();
    candidates
}

#[cfg(target_os = "linux")]
async fn register_portal_host_app(connection: &zbus::Connection, app_id: &str) -> zbus::Result<()> {
    let registry = zbus::Proxy::new(
        connection,
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.host.portal.Registry",
    )
    .await?;
    let options = HashMap::<String, zbus::zvariant::OwnedValue>::new();
    registry.call("Register", &(app_id, options)).await
}

#[cfg(target_os = "linux")]
async fn create_registered_portal_connection() -> Result<zbus::Connection, zbus::Error> {
    // Host registration is scoped to this D-Bus connection. KDE validates the
    // ID against an installed .desktop filename, so Electron supplies the exact
    // resolved ID through GSM_INPUT_SERVER_APP_ID.
    let connection = zbus::Connection::session().await?;
    let mut errors = Vec::new();
    for app_id in portal_app_id_candidates(std::env::var("GSM_INPUT_SERVER_APP_ID").ok()) {
        match register_portal_host_app(&connection, &app_id).await {
            Ok(()) => {
                info!(
                    app_id,
                    "registered host application ID with the desktop portal"
                );
                return Ok(connection);
            }
            Err(err) => errors.push(format!("{app_id}: {err}")),
        }
    }

    // Older xdg-desktop-portal releases do not expose the host Registry. Let
    // ashpd attempt session creation because those versions may not require it.
    warn!(
        "could not register a host application ID with the desktop portal: {}",
        errors.join("; ")
    );
    Ok(connection)
}

#[cfg(target_os = "linux")]
fn portal_error_message(cause: impl std::fmt::Display) -> String {
    format!("Wayland GlobalShortcuts portal unavailable: {cause}")
}

#[cfg(target_os = "linux")]
fn portal_skipped_bindings_error(skipped: &[String]) -> Option<String> {
    (!skipped.is_empty()).then(|| {
        format!(
            "Unsupported Wayland portal shortcut(s): {}",
            skipped.join("; ")
        )
    })
}

#[cfg(target_os = "linux")]
async fn wait_for_portal_retry(rebind_rx: &mut mpsc::UnboundedReceiver<()>) -> bool {
    tokio::select! {
        _ = time::sleep(Duration::from_secs(2)) => true,
        update = rebind_rx.recv() => update.is_some(),
    }
}

#[cfg(target_os = "linux")]
fn publish_portal_shortcuts(
    manual_hotkey: &SharedManualHotkey,
    tx: &broadcast::Sender<String>,
    configured: &PortalShortcutBindings,
    shortcuts: &[Shortcut],
) -> bool {
    let kde = std::env::var("XDG_CURRENT_DESKTOP").is_ok_and(|desktop| {
        desktop.split(':').any(|name| name.eq_ignore_ascii_case("KDE"))
    });
    let bound_ids = shortcuts
        .iter()
        // KDE returns registered actions even when a conflict or user
        // choice leaves the action without a key. Other portal backends
        // may omit trigger descriptions for shortcuts that do work.
        .filter(|shortcut| !kde || !shortcut.trigger_description().trim().is_empty())
        .map(|shortcut| shortcut.id())
        .collect::<HashSet<_>>();
    let missing = configured
        .bindings
        .iter()
        .filter(|binding| !bound_ids.contains(binding.portal_id.as_str()))
        .map(|binding| binding.action_id.as_str())
        .collect::<Vec<_>>();
    let mut binding_problems = configured.skipped.clone();
    if !missing.is_empty() {
        binding_problems.push(format!(
            "No desktop shortcut is assigned for {}. Assign it in your desktop’s keyboard shortcuts settings.",
            missing.join(", ")
        ));
    }
    let manual_requested = configured
        .bindings
        .iter()
        .any(|binding| binding.action_id == MANUAL_HOTKEY_ACTION_ID)
        || configured
            .skipped
            .iter()
            .any(|entry| entry.starts_with(MANUAL_HOTKEY_ACTION_ID));
    let manual_bound = bound_ids.contains(MANUAL_PORTAL_SHORTCUT_ID);
    let status_error = (!binding_problems.is_empty()).then(|| binding_problems.join("; "));

    update_hotkey_status(
        manual_hotkey,
        tx,
        !manual_requested || manual_bound,
        status_error,
        shortcuts.iter()
            .find(|s| s.id() == MANUAL_PORTAL_SHORTCUT_ID)
            .map(|s| s.trigger_description().trim().to_owned())
            .filter(|s| !s.is_empty()),
    );
    !missing.is_empty()
}

#[cfg(target_os = "linux")]
async fn wayland_portal_hotkey_loop(
    tx: broadcast::Sender<String>,
    manual_hotkey: SharedManualHotkey,
    features: FeatureRegistry,
    mut rebind_rx: mpsc::UnboundedReceiver<()>,
) {
    let mut pending_rebind = true;
    let mut opened_configuration = false;
    'updates: loop {
        if !pending_rebind && rebind_rx.recv().await.is_none() {
            return;
        }
        pending_rebind = false;

        // The overlay sends manual and app shortcut configurations back to
        // back. Coalesce them into one portal request and one KDE settings view.
        time::sleep(Duration::from_millis(100)).await;
        while rebind_rx.try_recv().is_ok() {}

        if !features.is_enabled(ServiceFeature::Keyboard) {
            set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, None);
            continue;
        }

        let configured = {
            let guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
            portal_shortcut_bindings(&guard)
        };
        for skipped in &configured.skipped {
            warn!("skipping Wayland portal shortcut {skipped}");
        }
        if configured.bindings.is_empty() {
            let error = portal_skipped_bindings_error(&configured.skipped);
            set_manual_hotkey_listener_status(&manual_hotkey, &tx, error.is_none(), error);
            continue;
        }

        let connection = match create_registered_portal_connection().await {
            Ok(connection) => connection,
            Err(err) => {
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                pending_rebind = true;
                if !wait_for_portal_retry(&mut rebind_rx).await {
                    return;
                }
                continue;
            }
        };
        let portal = match GlobalShortcuts::with_connection(connection).await {
            Ok(portal) => portal,
            Err(err) => {
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                pending_rebind = true;
                if !wait_for_portal_retry(&mut rebind_rx).await {
                    return;
                }
                continue;
            }
        };
        let mut activated = match portal.receive_activated().await {
            Ok(stream) => stream,
            Err(err) => {
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                pending_rebind = true;
                if !wait_for_portal_retry(&mut rebind_rx).await {
                    return;
                }
                continue;
            }
        };
        let mut deactivated = match portal.receive_deactivated().await {
            Ok(stream) => stream,
            Err(err) => {
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                pending_rebind = true;
                if !wait_for_portal_retry(&mut rebind_rx).await {
                    return;
                }
                continue;
            }
        };
        let mut shortcuts_changed = match portal.receive_shortcuts_changed().await {
            Ok(stream) => stream,
            Err(err) => {
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                pending_rebind = true;
                if !wait_for_portal_retry(&mut rebind_rx).await {
                    return;
                }
                continue;
            }
        };
        let session = match portal.create_session(CreateSessionOptions::default()).await {
            Ok(session) => session,
            Err(err) => {
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                pending_rebind = true;
                if !wait_for_portal_retry(&mut rebind_rx).await {
                    return;
                }
                continue;
            }
        };

        let shortcuts = configured
            .bindings
            .iter()
            .map(|binding| {
                NewShortcut::new(binding.portal_id.clone(), binding.description.clone())
                    .preferred_trigger(Some(binding.trigger.as_str()))
            })
            .collect::<Vec<_>>();
        info!(
            shortcuts = %configured.bindings
                .iter()
                .map(|binding| format!("{}={}", binding.action_id, binding.trigger))
                .collect::<Vec<_>>()
                .join(", "),
            "requesting Wayland portal shortcuts"
        );
        let (response, updates_closed) = {
            let bind_request =
                portal.bind_shortcuts(&session, &shortcuts, None, BindShortcutsOptions::default());
            tokio::pin!(bind_request);
            tokio::select! {
                result = &mut bind_request => {
                    (Some(result.and_then(|request| request.response())), false)
                },
                update = rebind_rx.recv() => (None, update.is_none()),
            }
        };
        if updates_closed {
            release_active_hotkeys(&tx, &manual_hotkey);
            let _ = session.close().await;
            return;
        }
        let Some(response) = response else {
            release_active_hotkeys(&tx, &manual_hotkey);
            let _ = session.close().await;
            pending_rebind = true;
            continue;
        };
        let response = match response {
            Ok(response) => response,
            Err(err) => {
                release_active_hotkeys(&tx, &manual_hotkey);
                let _ = session.close().await;
                let retry = !matches!(err, ashpd::Error::Response(_));
                let message = portal_error_message(err);
                warn!("{message}");
                set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
                if retry {
                    pending_rebind = true;
                    if !wait_for_portal_retry(&mut rebind_rx).await {
                        return;
                    }
                }
                continue;
            }
        };
        let unassigned = publish_portal_shortcuts(
            &manual_hotkey, &tx, &configured, response.shortcuts(),
        );
        info!("Wayland GlobalShortcuts portal initialized");
        // A compositor can remember unassigned actions (for example after a
        // conflict). BindShortcuts returns those without a new approval UI.
        // Use the portal's configuration request once, and respect cancellation.
        if unassigned && !opened_configuration && portal.version() >= 2 {
            opened_configuration = true;
            let result = portal.configure_shortcuts(
                &session, None, ConfigureShortcutsOptions::default(),
            ).await;
            if let Err(error) = result {
                warn!("could not open Wayland shortcut configuration: {error}");
            }
        }

        loop {
            tokio::select! {
                changed = shortcuts_changed.next() => match changed {
                    Some(signal) => {
                        publish_portal_shortcuts(&manual_hotkey, &tx, &configured, signal.shortcuts());
                    },
                    None => {
                        pending_rebind = true;
                        break;
                    }
                },
                signal = activated.next() => match signal {
                    Some(signal) => handle_portal_hotkey_edge(
                        &tx,
                        &manual_hotkey,
                        signal.shortcut_id(),
                        true,
                    ),
                    None => {
                        warn!("Wayland portal Activated signal stream ended");
                        pending_rebind = true;
                        break;
                    }
                },
                signal = deactivated.next() => match signal {
                    Some(signal) => handle_portal_hotkey_edge(
                        &tx,
                        &manual_hotkey,
                        signal.shortcut_id(),
                        false,
                    ),
                    None => {
                        warn!("Wayland portal Deactivated signal stream ended");
                        pending_rebind = true;
                        break;
                    }
                },
                update = rebind_rx.recv() => {
                    if update.is_none() {
                        release_active_hotkeys(&tx, &manual_hotkey);
                        let _ = session.close().await;
                        return;
                    }
                    pending_rebind = true;
                    break;
                }
            }
        }
        release_active_hotkeys(&tx, &manual_hotkey);
        let _ = session.close().await;
        if pending_rebind {
            continue 'updates;
        }
    }
}

fn keyboard_input_thread(
    tx: broadcast::Sender<String>,
    manual_hotkey: SharedManualHotkey,
    features: FeatureRegistry,
    running: Arc<AtomicBool>,
) {
    let mut pressed_keys = HashSet::new();
    let mut pressed_mouse_buttons = HashSet::new();
    set_manual_hotkey_listener_status(&manual_hotkey, &tx, true, None);
    info!("global keyboard and mouse listener initialized");

    let tx_for_listener = tx.clone();
    let manual_hotkey_for_listener = manual_hotkey.clone();
    let features_for_listener = features.clone();
    let result = listen_global_keyboard(move |event| {
        handle_manual_keyboard_event(
            &tx_for_listener,
            &manual_hotkey_for_listener,
            &features_for_listener,
            &mut pressed_keys,
            &mut pressed_mouse_buttons,
            event,
        );
    });

    running.store(false, Ordering::Release);
    if let Err(err) = result {
        let message = format!("{err:?}");
        warn!("global keyboard listener unavailable: {message}");
        set_manual_hotkey_listener_status(&manual_hotkey, &tx, false, Some(message));
    }
}

fn release_active_hotkeys(tx: &broadcast::Sender<String>, manual_hotkey: &SharedManualHotkey) {
    let (manual_release, app_releases) = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        let manual_release = guard.active.then(|| {
            guard.active = false;
            json!({
                "type": "manual_hotkey_event",
                "state": "released",
            })
            .to_string()
        });
        let app_releases = guard
            .app_hotkeys
            .iter_mut()
            .filter_map(|(id, entry)| {
                if entry.active {
                    entry.active = false;
                    Some(app_hotkey_event_payload(id, "released"))
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        (manual_release, app_releases)
    };

    if let Some(payload) = manual_release {
        send_broadcast(tx, payload, "manual_hotkey_event(feature_released)");
    }
    for payload in app_releases {
        send_broadcast(tx, payload, "app_hotkey_event(feature_released)");
    }
}

fn deactivate_keyboard_capability(
    tx: &broadcast::Sender<String>,
    manual_hotkey: &SharedManualHotkey,
) {
    release_active_hotkeys(tx, manual_hotkey);
    let status = {
        let mut guard = manual_hotkey.lock().expect("manual hotkey mutex poisoned");
        guard.status.available = false;
        guard.status.error = None;
        manual_hotkey_status_payload(&guard).to_string()
    };
    send_broadcast(tx, status, "keyboard_listener_status(feature_released)");
}

async fn optional_feature_lifecycle_loop(
    features: FeatureRegistry,
    tx: broadcast::Sender<String>,
    language: &'static Language,
    manual_hotkey: SharedManualHotkey,
    wayland: bool,
) {
    let mut changes = features.subscribe();
    let keyboard_running = Arc::new(AtomicBool::new(false));
    let mut keyboard_was_enabled = false;
    let mut sudachi_was_enabled = false;

    loop {
        let keyboard_enabled = features.is_enabled(ServiceFeature::Keyboard);
        let sudachi_enabled = features.is_enabled(ServiceFeature::Sudachi);

        if keyboard_enabled && !wayland && !keyboard_running.swap(true, Ordering::AcqRel) {
            let tx_for_keyboard = tx.clone();
            let hotkey_for_keyboard = manual_hotkey.clone();
            let features_for_keyboard = features.clone();
            let running_for_keyboard = keyboard_running.clone();
            thread::spawn(move || {
                keyboard_input_thread(
                    tx_for_keyboard,
                    hotkey_for_keyboard,
                    features_for_keyboard,
                    running_for_keyboard,
                )
            });
        } else if keyboard_was_enabled && !keyboard_enabled {
            deactivate_keyboard_capability(&tx, &manual_hotkey);
        } else if keyboard_enabled
            && !keyboard_was_enabled
            && !wayland
            && keyboard_running.load(Ordering::Acquire)
        {
            set_manual_hotkey_listener_status(&manual_hotkey, &tx, true, None);
        }

        if sudachi_was_enabled && !sudachi_enabled {
            language.release_standalone().await;
        }

        keyboard_was_enabled = keyboard_enabled;
        sudachi_was_enabled = sudachi_enabled;

        if changes.changed().await.is_err() {
            return;
        }
    }
}

// ---------------------------------- main ------------------------------------

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let _ = tracing_subscriber::fmt()
        .with_target(false)
        .with_writer(std::io::stderr)
        .try_init();
    let args = Args::parse();
    let wayland = is_wayland_session();
    let features = FeatureRegistry::new(baseline_features_from_args(&args.enable_features));
    let bind: SocketAddr = format!("{}:{}", args.host, args.port)
        .parse()
        .expect("invalid bind addr");
    // Bind before initializing any input loops. Port 0 gives us an OS-reserved
    // ephemeral port and avoids the check-then-bind race of probing in a parent
    // process first.
    let listener = match TcpListener::bind(bind).await {
        Ok(listener) => listener,
        Err(err) => {
            error!("failed to bind input server at {bind}: {err}");
            std::process::exit(1);
        }
    };
    let bound_addr = listener
        .local_addr()
        .expect("listener must have a local socket address");

    let (tx, _rx) = broadcast::channel::<String>(2048);

    // Leak states so spawned tasks can use 'static reference.
    let states: &'static SharedStates = Box::leak(Box::new(Mutex::new(HashMap::new())));
    let device_blacklist: SharedDeviceBlacklist =
        Arc::new(StdMutex::new(gamepad_device_blacklist_from_env()));
    let (language, shutdown) = if std::env::var_os(PIPE_ENV).as_deref() == Some(std::ffi::OsStr::new("1")) {
        let (desktop, shutdown) = DesktopLanguage::start();
        (Language::Desktop(desktop), Some(shutdown))
    } else {
        let service = Arc::new(LanguageService::from_env());
        tokio::spawn(LanguageService::unload_when_idle(Arc::downgrade(&service)));
        (Language::Standalone(service), None)
    };
    let language = Box::leak(Box::new(language));
    emit_input_server_ready(bound_addr);
    let manual_hotkey: SharedManualHotkey = Arc::new(StdMutex::new(ManualHotkeyState {
        status: ManualHotkeyStatus {
            available: features.is_enabled(ServiceFeature::Keyboard),
            error: None,
            configured_hotkey: None,
            assigned_hotkey: None,
        },
        ..ManualHotkeyState::default()
    }));

    let cfg = Config::default();

    let (portal_rebind_tx, portal_rebind_rx) = mpsc::unbounded_channel::<()>();
    #[cfg(target_os = "linux")]
    let portal_rebind = if wayland {
        tokio::spawn(wayland_portal_hotkey_loop(
            tx.clone(),
            manual_hotkey.clone(),
            features.clone(),
            portal_rebind_rx,
        ));
        Some(portal_rebind_tx)
    } else {
        drop(portal_rebind_tx);
        drop(portal_rebind_rx);
        None
    };
    #[cfg(not(target_os = "linux"))]
    let portal_rebind = {
        drop(portal_rebind_tx);
        drop(portal_rebind_rx);
        None
    };

    // Websocket server + axis repeat run on tokio.
    tokio::spawn(websocket_server(
        listener,
        SocketServices {
            tx: tx.clone(),
            states,
            device_blacklist: device_blacklist.clone(),
            language,
            manual_hotkey: manual_hotkey.clone(),
            features: features.clone(),
            portal_rebind,
        },
    ));
    let axis_changed = Arc::new(Notify::new());
    tokio::spawn(axis_repeat_loop(
        tx.clone(),
        states,
        device_blacklist.clone(),
        cfg.clone(),
        Some(axis_changed.clone()),
    ));
    tokio::spawn(optional_feature_lifecycle_loop(
        features.clone(),
        tx.clone(),
        language,
        manual_hotkey.clone(),
        wayland,
    ));

    // Keep each platform's native controller handles on their owning OS thread.
    {
        let tx2 = tx.clone();
        let device_blacklist2 = device_blacklist.clone();
        let cfg2 = cfg.clone();
        #[cfg(target_os = "windows")]
        thread::spawn(move || {
            gamepad_input::input_thread(tx2, states, device_blacklist2, cfg2, axis_changed)
        });
        #[cfg(not(target_os = "windows"))]
        thread::spawn(move || {
            gilrs_input_thread(tx2, states, device_blacklist2, cfg2, Some(axis_changed))
        });
    }
    info!("startup complete: {:?}", features.snapshot());
    if let Some(shutdown) = shutdown {
        let _ = shutdown.await;
    } else {
        std::future::pending::<()>().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_stick_repeats_resume_on_input_and_stop_on_release() {
        let states = Mutex::new(HashMap::from([(0, GamepadState::new("pad".into()))]));
        let changed = Arc::new(Notify::new());
        let (tx, mut rx) = broadcast::channel(8);
        let repeat = axis_repeat_loop(
            tx,
            &states,
            Default::default(),
            Config::default(),
            Some(changed.clone()),
        );
        let exercise = async {
            assert!(time::timeout(Duration::from_millis(50), rx.recv())
                .await
                .is_err());
            states
                .lock()
                .await
                .get_mut(&0)
                .unwrap()
                .axes
                .insert("left_x".into(), 1.0);
            changed.notify_one();
            for _ in 0..2 {
                let message = time::timeout(Duration::from_secs(2), rx.recv())
                    .await
                    .unwrap()
                    .unwrap();
                let event: Value = serde_json::from_str(&message).unwrap();
                assert_eq!(event["axis"], "left_x");
                assert_eq!(event["value"], 1.0);
            }
            states
                .lock()
                .await
                .get_mut(&0)
                .unwrap()
                .axes
                .insert("left_x".into(), 0.0);
            assert!(time::timeout(Duration::from_millis(60), rx.recv())
                .await
                .is_err());
        };
        tokio::select! {
            _ = repeat => panic!("repeat task exited"),
            _ = exercise => {}
        }
    }

    #[test]
    fn tokenization_request_ids_are_optional_and_preserved() {
        for request_id in [None, Some(json!(17)), Some(json!("generation-2"))] {
            let mut request = json!({"type": "tokenize", "text": "日本語", "blockIndex": 0});
            if let Some(value) = request_id.clone() {
                request["requestId"] = value;
            }
            match serde_json::from_value::<ClientMsg>(request).unwrap() {
                ClientMsg::Tokenize {
                    request_id: actual, ..
                } => assert_eq!(actual, request_id),
                _ => panic!("expected tokenization request"),
            }
        }
    }

    #[test]
    fn ready_message_reports_the_actual_bound_endpoint() {
        let endpoint: SocketAddr = "127.0.0.1:49152".parse().unwrap();
        assert_eq!(
            input_server_ready_message(endpoint),
            r#"GSM_INPUT_SERVER_READY:{"host":"127.0.0.1","port":49152}"#
        );
    }

    #[test]
    fn input_server_uses_an_os_selected_port_by_default() {
        let args = Args::try_parse_from(["gsm_overlay_server"]).unwrap();
        assert_eq!(args.port, 0);
    }

    #[test]
    fn tokenizer_backend_defaults_to_sudachi() {
        assert_eq!(
            ServerTokenizerBackend::from_value(Some("sudachi")),
            ServerTokenizerBackend::Sudachi
        );
        assert_eq!(
            ServerTokenizerBackend::from_value(Some("mecab")),
            ServerTokenizerBackend::Sudachi
        );
        assert_eq!(
            ServerTokenizerBackend::from_value(Some("unknown")),
            ServerTokenizerBackend::Sudachi
        );
        assert_eq!(
            ServerTokenizerBackend::from_value(None),
            ServerTokenizerBackend::Sudachi
        );
    }

    #[test]
    fn tokenization_request_deserializes_request_scoped_dictionary() {
        let message = serde_json::from_str::<ClientMsg>(
            r#"{"type":"tokenize","text":"食べた。","dictionary":"small"}"#,
        )
        .expect("tokenization request should deserialize");

        match message {
            ClientMsg::Tokenize { _dictionary: dictionary, .. } => {
                assert_eq!(dictionary.as_deref(), Some("small"));
            }
            _ => panic!("expected tokenization request"),
        }
    }

    #[test]
    fn device_blacklist_normalization_trims_deduplicates_and_drops_empty_entries() {
        let normalized = normalize_device_blacklist(vec![
            "  BT D700  ".to_string(),
            "".to_string(),
            "BT D700".to_string(),
            "Xbox 360 Controller".to_string(),
        ]);

        assert_eq!(normalized.len(), 2);
        assert!(normalized.contains("BT D700"));
        assert!(normalized.contains("Xbox 360 Controller"));
    }

    #[test]
    fn empty_device_blacklist_entries_are_rejected() {
        assert_eq!(normalize_device_blacklist_entry("   "), None);
        assert_eq!(
            normalize_device_blacklist_entry("  Keychron Link  "),
            Some("Keychron Link".to_string())
        );
    }

    #[test]
    fn modifier_only_manual_hotkey_parses() {
        let binding = parse_manual_hotkey_binding("Shift").expect("shift hotkey should parse");
        assert_eq!(binding.key, None);
        assert!(binding.modifiers.shift);
        assert!(!binding.modifiers.ctrl);
    }

    #[test]
    fn modifier_plus_key_manual_hotkey_parses() {
        let binding =
            parse_manual_hotkey_binding("Shift+Space").expect("shift+space hotkey should parse");
        assert_eq!(binding.key, Some(KeyboardKey::Space));
        assert_eq!(binding.mouse_button, None);
        assert!(binding.modifiers.shift);
    }

    #[test]
    fn mouse_hotkeys_parse_and_activate() {
        let plain_binding =
            parse_manual_hotkey_binding("Mouse4").expect("plain mouse4 hotkey should parse");
        assert_eq!(plain_binding.mouse_button, Some(MouseButton::Unknown(1)));

        let binding =
            parse_manual_hotkey_binding("Shift+Mouse4").expect("mouse4 hotkey should parse");
        assert_eq!(binding.key, None);
        assert_eq!(binding.mouse_button, Some(MouseButton::Unknown(1)));
        assert!(binding.modifiers.shift);

        let mut pressed_keys = HashSet::new();
        let mut pressed_mouse_buttons = HashSet::new();
        pressed_mouse_buttons.insert(MouseButton::Unknown(1));
        assert!(!manual_hotkey_binding_active_with_mouse(
            &binding,
            &pressed_keys,
            &pressed_mouse_buttons,
        ));

        pressed_keys.insert(KeyboardKey::ShiftLeft);
        assert!(manual_hotkey_binding_active_with_mouse(
            &binding,
            &pressed_keys,
            &pressed_mouse_buttons,
        ));
    }

    #[test]
    fn mouse_button_names_match_browser_back_and_forward_buttons() {
        assert_eq!(
            rdev_button_to_string(&MouseButton::Unknown(1)),
            Some("Mouse4")
        );
        assert_eq!(
            rdev_button_to_string(&MouseButton::Unknown(2)),
            Some("Mouse5")
        );
    }

    #[test]
    fn manual_hotkey_binding_activation_supports_modifier_only_and_key_bindings() {
        let modifier_only =
            parse_manual_hotkey_binding("Shift").expect("modifier-only hotkey should parse");
        let modifier_with_key =
            parse_manual_hotkey_binding("Shift+Space").expect("modifier+key hotkey should parse");

        let mut pressed_keys = HashSet::new();
        pressed_keys.insert(KeyboardKey::ShiftLeft);
        assert!(manual_hotkey_binding_active(&modifier_only, &pressed_keys));
        assert!(!manual_hotkey_binding_active(
            &modifier_with_key,
            &pressed_keys
        ));

        pressed_keys.insert(KeyboardKey::Space);
        assert!(manual_hotkey_binding_active(
            &modifier_with_key,
            &pressed_keys
        ));

        pressed_keys.remove(&KeyboardKey::ShiftLeft);
        assert!(!manual_hotkey_binding_active(&modifier_only, &pressed_keys));
        assert!(!manual_hotkey_binding_active(
            &modifier_with_key,
            &pressed_keys
        ));
    }

    #[test]
    fn keyboard_broadcast_respects_allowlist_and_capture_all() {
        let mut state = ManualHotkeyState::default();

        // Default-deny: with no allowlist and no capture session, nothing leaks.
        assert!(!should_broadcast_key(&state, "KeyA"));
        assert!(!should_broadcast_key(&state, "Enter"));

        // Only allowlisted control keys are broadcast; typed text stays private.
        state.capture_keys.insert("Enter".to_string());
        state.capture_keys.insert("ShiftLeft".to_string());
        assert!(should_broadcast_key(&state, "Enter"));
        assert!(should_broadcast_key(&state, "ShiftLeft"));
        assert!(!should_broadcast_key(&state, "KeyA"));

        // capture-all (settings recording a binding) overrides the allowlist.
        state.capture_all = true;
        assert!(should_broadcast_key(&state, "KeyA"));
    }

    #[test]
    fn keyboard_subscriptions_do_not_replace_other_consumers() {
        let mut state = ManualHotkeyState::default();
        state.capture_keys.insert("Enter".into());
        state
            .capture_subscriptions
            .insert(1, HashSet::from(["Backquote".into()]));
        state
            .capture_subscriptions
            .insert(2, HashSet::from(["Backquote".into(), "KeyA".into()]));
        assert!(should_broadcast_key(&state, "Backquote"));
        assert!(!should_broadcast_key(&state, "KeyB"));
        state.capture_subscriptions.remove(&1);
        assert!(should_broadcast_key(&state, "Backquote"));
        state.capture_subscriptions.remove(&2);
        assert!(!should_broadcast_key(&state, "Backquote"));
        assert!(!should_broadcast_key(&state, "KeyA"));
        assert!(should_broadcast_key(&state, "Enter"));
    }

    #[test]
    fn gamepad_capture_routes_controls_only_to_owner_and_releases_safely() {
        let capture = GamepadCaptureRegistry::default();
        let button = r#"{"type":"button","device":"pad","button":0,"pressed":true}"#;
        let service_info = r#"{"type":"service_info"}"#;

        assert!(capture.should_route(1, button));
        assert!(capture.acquire(1));
        assert!(capture.should_route(1, button));
        assert!(!capture.should_route(2, button));
        assert!(capture.should_route(2, service_info));
        let captured_button = capture.tag_control_payload(button.to_string());
        assert!(!capture.acquire(2));
        assert!(!capture.release(2));
        assert!(capture.release(1));
        assert!(capture.should_route(2, button));
        assert!(capture.should_route(1, &captured_button));
        assert!(!capture.should_route(2, &captured_button));
    }

    #[test]
    fn gamepad_capture_command_deserializes() {
        let message = serde_json::from_str::<ClientMsg>(
            r#"{"type":"configure_gamepad_capture","enabled":true}"#,
        )
        .expect("gamepad capture request should deserialize");

        assert!(matches!(
            message,
            ClientMsg::ConfigureGamepadCapture { enabled: true }
        ));
    }

    #[test]
    fn extended_function_keys_parse_to_windows_vk_unknown_codes() {
        let f13 = parse_manual_hotkey_key("F13").expect("F13 should parse");
        assert_eq!(f13, KeyboardKey::Unknown(124));
        let f24 = parse_manual_hotkey_key("f24").expect("F24 should parse");
        assert_eq!(f24, KeyboardKey::Unknown(135));
    }

    #[test]
    fn app_hotkey_binding_activates_from_pressed_keys() {
        // F13 (Unknown(124)) and a modifier combo both evaluate via the shared
        // manual_hotkey_binding_active path used by app hotkeys.
        let f13 = parse_manual_hotkey_binding("F13").expect("F13 hotkey should parse");
        let alt_shift_h = parse_manual_hotkey_binding("Alt+Shift+H").expect("combo should parse");

        let mut pressed_keys = HashSet::new();
        assert!(!manual_hotkey_binding_active(&f13, &pressed_keys));

        pressed_keys.insert(KeyboardKey::Unknown(124));
        assert!(manual_hotkey_binding_active(&f13, &pressed_keys));
        assert!(!manual_hotkey_binding_active(&alt_shift_h, &pressed_keys));

        pressed_keys.clear();
        pressed_keys.insert(KeyboardKey::Alt);
        pressed_keys.insert(KeyboardKey::ShiftLeft);
        pressed_keys.insert(KeyboardKey::KeyH);
        assert!(manual_hotkey_binding_active(&alt_shift_h, &pressed_keys));
    }

    #[test]
    fn hotkey_strings_map_to_xdg_portal_triggers() {
        assert_eq!(
            hotkey_to_portal_trigger("Shift+Space").as_deref(),
            Ok("SHIFT+space")
        );
        assert_eq!(
            hotkey_to_portal_trigger("Alt+Shift+H").as_deref(),
            Ok("ALT+SHIFT+h")
        );
        assert_eq!(
            hotkey_to_portal_trigger("Ctrl+PageUp").as_deref(),
            Ok("CTRL+Page_Up")
        );
        assert!(hotkey_to_portal_trigger("Shift").is_err());
        assert!(hotkey_to_portal_trigger("Mouse4").is_err());
    }

    #[test]
    fn wayland_detection_honors_the_explicit_raw_input_override() {
        assert!(should_use_wayland_portal(
            true,
            Some("wayland"),
            Some("wayland-0"),
            None
        ));
        assert!(!should_use_wayland_portal(
            true,
            Some("wayland"),
            Some("wayland-0"),
            Some("rdev")
        ));
        assert!(!should_use_wayland_portal(
            true,
            Some("x11"),
            Some("  "),
            None
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn portal_bindings_include_overlay_actions_and_skip_unsupported_inputs() {
        let mut state = ManualHotkeyState {
            binding: Some(parse_manual_hotkey_binding("Shift+Space").unwrap()),
            binding_label: Some("Shift+Space".to_string()),
            ..ManualHotkeyState::default()
        };
        state.app_hotkeys.insert(
            "toggleWindow".to_string(),
            AppHotkeyEntry {
                binding: parse_manual_hotkey_binding("Alt+H").unwrap(),
                hotkey: "Alt+H".to_string(),
                active: false,
            },
        );
        state.app_hotkeys.insert(
            "mouseAction".to_string(),
            AppHotkeyEntry {
                binding: parse_manual_hotkey_binding("Mouse4").unwrap(),
                hotkey: "Mouse4".to_string(),
                active: false,
            },
        );

        let configured = portal_shortcut_bindings(&state);
        assert_eq!(configured.bindings.len(), 2);
        assert!(configured
            .bindings
            .iter()
            .any(|binding| binding.action_id == "manual-show" && binding.trigger == "SHIFT+space"));
        assert!(configured
            .bindings
            .iter()
            .any(|binding| binding.action_id == "toggleWindow" && binding.trigger == "ALT+h"));
        assert_eq!(configured.skipped.len(), 1);
        assert!(configured.skipped[0].contains("mouseAction"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn portal_app_id_prefers_the_resolved_desktop_identity() {
        assert_eq!(
            portal_app_id_candidates(Some(
                "GameSentenceMiner-2026.8.3-beta.1.AppImage.desktop".to_string()
            ))[0],
            "GameSentenceMiner-2026.8.3-beta.1.AppImage"
        );
    }

    #[test]
    fn resync_keeps_a_held_shortcut_and_its_desktop_assignment() {
        let shared = SharedManualHotkey::default();
        let (tx, mut events) = broadcast::channel(8);
        assert!(configure_manual_hotkey(&shared, &tx, true, "Shift+Space").unwrap());
        events.try_recv().unwrap();
        {
            let mut state = shared.lock().unwrap();
            state.active = true;
            state.status.assigned_hotkey = Some("Alt+Q".into());
        }
        assert!(!configure_manual_hotkey(&shared, &tx, true, "Shift+Space").unwrap());
        assert!(events.try_recv().is_err());
        {
            let state = shared.lock().unwrap();
            assert!(state.active);
            assert_eq!(manual_hotkey_status_payload(&state)["assignedHotkey"], "Alt+Q");
        }
        assert!(configure_manual_hotkey(&shared, &tx, false, "").unwrap());
        assert!(events.try_recv().unwrap().contains("released"));
        assert!(shared.lock().unwrap().status.assigned_hotkey.is_none());
    }

    #[test]
    fn portal_edges_preserve_press_and_release_semantics() {
        let mut state = ManualHotkeyState {
            binding: Some(parse_manual_hotkey_binding("Shift+Space").unwrap()),
            binding_label: Some("Shift+Space".to_string()),
            ..ManualHotkeyState::default()
        };

        let pressed = dispatch_hotkey_edge(&mut state, MANUAL_HOTKEY_ACTION_ID, true)
            .unwrap()
            .expect("first press should emit an event");
        assert_eq!(
            serde_json::from_str::<Value>(&pressed).unwrap(),
            json!({"type": "manual_hotkey_event", "state": "pressed"})
        );
        assert!(
            dispatch_hotkey_edge(&mut state, MANUAL_HOTKEY_ACTION_ID, true)
                .unwrap()
                .is_none()
        );

        let released = dispatch_hotkey_edge(&mut state, MANUAL_HOTKEY_ACTION_ID, false)
            .unwrap()
            .expect("release should emit an event");
        assert_eq!(
            serde_json::from_str::<Value>(&released).unwrap(),
            json!({"type": "manual_hotkey_event", "state": "released"})
        );
    }
}
