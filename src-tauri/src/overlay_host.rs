//! Native Rust Overlay Host: owns overlay windows, settings, hotkeys, Magpie tracking,
//! AFK/Pomodoro timers, Jiten/Local Vocabulary caches, VN-Guide controller,
//! WebSocket gateway (`/ws/overlay` + `/get_websocket_port` failover), and `gsm_overlay_server` sync.
//!
//! Replaces `GSM_Overlay/main.js` and `GSM_Overlay/backend_connector.js` completely, eliminating
//! Node.js subprocesses and Electron BrowserWindows from the overlay pipeline.

use crate::desktop_state::{self, DesktopState};
use crate::dictionary_host::{self, overlay_data_path, overlay_resources_root, DictionaryManager};
use crate::overlay_jiten::{derive_jiten_api_base, local_vocabulary_ws_request, JitenParseCache};
use crate::overlay_magpie::{
    collect_displays, cursor_captured, is_window_above, magpie_info_to_renderer_json,
    project_magpie_cursor, read_native_magpie_info, register_magpie_scaling_message,
    renderer_signature, sample_pointer, select_target_display, source_focused, DisplayInfo,
    EdgeRect, MagpieInfo,
};
use crate::overlay_pointer::{PointerPacer, IDLE_INTERVAL, RECENT_TEXT_WINDOW};
use crate::overlay_preload::{
    overlay_main_init_script, overlay_settings_init_script, overlay_simple_ipc_init_script,
    overlay_textfeed_init_script, overlay_vn_guide_hud_init_script,
};
use crate::overlay_settings::{
    apply_backend_profile_state, apply_gsm_owned_config_update, backend_profile_name,
    build_profile_snapshot, default_user_settings_map, is_modifier_only_hotkey, is_mouse_hotkey,
    load_settings_from_disk, normalize_user_settings, overlay_key_to_gsm_field,
    overlay_profile_state, record_guide_scene, resolve_hotkey_conflicts, restore_active_profile,
    save_settings_atomic, select_guide_scene, to_tauri_accelerator, DEFAULT_GSM_PROFILE_NAME,
    GLOBAL_HOTKEY_KEYS, OVERLAY_ACTIVE_PROFILE_KEY, OVERLAY_PROFILE_SETTINGS_KEY,
    OVERLAY_SETTINGS_PROFILES_ENABLED_KEY, VN_GUIDE_SCENE_SETTING_KEYS,
};
use crate::overlay_vn_guide::{
    compute_vn_guide_hud_layout, normalize_custom_page_url, normalize_vn_guide_custom_anchor,
    parse_guide_url, validated_catalogue_source, GuideStore, GuideUpdateCheck, VnGuideController,
};
use crate::{input_server, tray, window_platform};
use futures_util::{SinkExt, StreamExt};
use gsm_settings::gsm_config::get_configured_single_port;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub const OVERLAY_MAIN_LABEL: &str = "gsm-overlay-main";
pub const OVERLAY_SETTINGS_LABEL: &str = "gsm-overlay-settings";
pub const OVERLAY_OFFSET_LABEL: &str = "gsm-overlay-offset";
pub const OVERLAY_STARTUP_LABEL: &str = "gsm-overlay-startup";
pub const OVERLAY_REC_MANUAL_LABEL: &str = "gsm-overlay-rec-manual";
pub const OVERLAY_REC_FS_LABEL: &str = "gsm-overlay-rec-fs";
pub const OVERLAY_TEXTHOOKER_LABEL: &str = "gsm-overlay-texthooker";
pub const OVERLAY_VN_GUIDE_LABEL: &str = "gsm-overlay-vn-guide";
pub const OVERLAY_CUSTOM_PAGE_LABEL: &str = "gsm-custom-page";

const OVERLAY_ASSET_PREFIX: &str = "overlay";
const HOTKEY_COOLDOWN: Duration = Duration::from_millis(250);
// External companion pages can only dismiss their own window. No desktop token
// or general GSM IPC bridge is exposed to the page or to its frames.
const AUX_WINDOW_SCRIPT: &str = r#"(() => {
    if (window.top !== window) return;
    window.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            window.__TAURI_INTERNALS__?.invoke('overlay_aux_hide').catch(() => {});
        } else if (event.altKey && event.key === 'ArrowLeft') { event.preventDefault(); history.back(); }
        else if (event.altKey && event.key === 'ArrowRight') { event.preventDefault(); history.forward(); }
        else if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) { event.preventDefault(); location.reload(); }
    }, true);
})();"#;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn is_local_loopback_http_url(url: &url::Url) -> bool {
    url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "::1" | "[::1]"))
}

fn should_reset_interactions_on_input_disconnect(
    manual_hotkey_backend: &str,
    navigation_active: bool,
) -> bool {
    manual_hotkey_backend == "input_server" || navigation_active
}

fn resolve_manual_hotkey_focus(
    is_macos: bool,
    wayland_portal: bool,
    target_id: Option<u64>,
    target_pid: Option<u32>,
    reported_focused: bool,
    check_target: impl FnOnce(u64) -> bool,
    check_pid: impl FnOnce(u32) -> bool,
) -> bool {
    if wayland_portal {
        return true;
    }
    match target_id {
        Some(id) => {
            check_target(id)
                || (is_macos && target_pid.is_some_and(check_pid))
        }
        None if is_macos => target_pid.map_or(true, check_pid),
        None => reported_focused,
    }
}

fn normalize_external_http_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err("Invalid external link.".into());
    }
    let url = url::Url::parse(raw.trim()).map_err(|e| e.to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Only HTTP(S) links without credentials can be opened.".into());
    }
    Ok(url.into())
}

fn generate_window_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn effective_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn resolve_effective_platform(settings: &Map<String, Value>) -> String {
    if let Some(ov) = settings
        .get("platformOverride")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| matches!(*s, "win32" | "linux" | "darwin"))
    {
        return ov.to_string();
    }
    effective_platform().to_string()
}

fn resolve_gamepad_port(settings: &Map<String, Value>, app: Option<&AppHandle>) -> u16 {
    if let Some(app) = app {
        if let Some(p) = input_server::port(app) {
            return p;
        }
    }
    settings
        .get("gamepadServerPort")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .filter(|&p| p > 0)
        .unwrap_or(7276)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ManualModeType {
    Hold,
    Hybrid,
    Toggle,
}

impl ManualModeType {
    fn from_settings(settings: &Map<String, Value>) -> Self {
        match settings.get("manualModeType").and_then(Value::as_str) {
            Some("hybrid") => Self::Hybrid,
            Some("toggle") => Self::Toggle,
            _ => Self::Hold,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct ManualHotkeyMachine {
    key_down: bool,
    blocked_until_release: bool,
    active: bool,
    press_id: u64,
    #[cfg(any(windows, test))]
    activation_window: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum ManualHotkeyAction {
    SetActive(bool),
    CheckPopup(u64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InteractionReset {
    All,
    FocusLost,
    GameClick,
}

impl ManualHotkeyMachine {
    fn signal(
        &mut self,
        mode: ManualModeType,
        pressed: bool,
        popup_open: bool,
    ) -> Option<ManualHotkeyAction> {
        if self.key_down == pressed {
            return None;
        }
        self.key_down = pressed;
        if pressed {
            self.press_id = self.press_id.wrapping_add(1);
        }
        let next = match mode {
            ManualModeType::Hybrid if !pressed && self.active => {
                return (!popup_open).then_some(ManualHotkeyAction::CheckPopup(self.press_id));
            }
            ManualModeType::Hold | ManualModeType::Hybrid => pressed,
            ManualModeType::Toggle => self.active ^ pressed,
        };
        let changed = self.active != next;
        self.active = next;
        changed.then_some(ManualHotkeyAction::SetActive(next))
    }

    fn finish_popup_check(&mut self, press_id: u64, mode: ManualModeType, visible: bool) -> bool {
        self.press_id == press_id && !visible && self.popup_closed(mode)
    }

    fn popup_closed(&mut self, mode: ManualModeType) -> bool {
        if mode == ManualModeType::Hybrid && !self.key_down {
            return std::mem::take(&mut self.active);
        }
        false
    }

    fn reset(&mut self) -> bool {
        self.key_down = false;
        self.blocked_until_release = false;
        std::mem::take(&mut self.active)
    }
}

#[derive(Clone, Debug, Default)]
struct PomodoroState {
    enabled: bool,
    mode: String,
    active: bool,
    remaining_secs: i64,
    started: bool,
    last_tick: Option<Instant>,
}

impl PomodoroState {
    fn tick(&mut self, now: Instant, work_secs: i64, break_secs: i64) -> bool {
        if !self.enabled || !self.active {
            self.last_tick = None;
            return false;
        }
        let Some(last) = self.last_tick else {
            self.last_tick = Some(now);
            return false;
        };
        let elapsed = now.saturating_duration_since(last).as_secs() as i64;
        if elapsed == 0 {
            return false;
        }
        self.last_tick = Some(last + Duration::from_secs(elapsed as u64));
        self.remaining_secs -= elapsed;
        while self.remaining_secs <= 0 {
            self.mode = if self.mode == "work" { "break" } else { "work" }.into();
            self.remaining_secs += if self.mode == "work" {
                work_secs.max(1)
            } else {
                break_secs.max(1)
            };
        }
        true
    }
}

#[allow(dead_code)]
#[derive(Clone, Debug, Default)]
struct GameWindowState {
    state: String,
    game: Option<String>,
    pid: Option<u32>,
    fullscreen: bool,
}

#[derive(Clone, Debug)]
enum Ws2Outbound {
    CoalescedConfig(Value),
    CoalescedMagpie(Value),
    Direct(Value),
}

fn merge_config_message(pending: &mut Option<Value>, update: Value) {
    let message =
        pending.get_or_insert_with(|| json!({"type":"set-gsm-overlay-config", "settings":{}}));
    if let Some(fields) = update["settings"].as_object() {
        message["settings"]
            .as_object_mut()
            .unwrap()
            .extend(fields.clone());
    }
}

fn carries_overlay_text(payload: &Value) -> bool {
    if payload["type"] == "word_coordinates" {
        return payload["data"].as_array().is_some_and(|words| {
            words.iter().any(|word| word["text"].as_str().is_some_and(|s| !s.trim().is_empty()))
        });
    }
    let sentence = payload.get("sentence").unwrap_or(payload);
    sentence.as_str().is_some_and(|s| !s.trim().is_empty())
        || sentence.is_number()
        || sentence.is_boolean()
}

#[derive(Clone, Copy, Debug)]
struct VnGuideDragOrigin {
    start_x: i32,
    start_y: i32,
    area_x: f64,
    area_y: f64,
    area_w: f64,
    area_h: f64,
    phys_w: u32,
    phys_h: u32,
    scale_factor: f64,
    hud_scale: f64,
}

#[derive(Clone, Debug, PartialEq)]
struct AppliedIgnoreMouseState {
    ignore: bool,
    focusable: bool,
    forward: bool,
    clickthrough: bool,
    lookup_polling: bool,
    regions: Option<Vec<[f64; 4]>>,
}

struct OverlayInner {
    running: bool,
    dictionary_ready: bool,
    manually_disabled: bool,
    pending_settings_tab: Option<String>,
    pending_settings_focus: bool,
    coverage_history: Vec<Value>,
    pending_config: Map<String, Value>,
    capture_available: Option<bool>,
    resize_mode: bool,
    navigation_active: bool,
    interaction_revealed: bool,
    translation_requested: bool,
    backend_config: Value,
    pause_sources: std::collections::HashSet<String>,
    manual_focus_deadline: Option<Instant>,
    goals_available: bool,
    last_text_payload: Value,
    shown_recommendations: std::collections::HashSet<String>,
    started_at_ms: Option<u64>,
    source: String,
    worker_gen: u64,
    overlay_data_dir: PathBuf,
    overlay_resources_dir: PathBuf,
    single_port: u16,
    user_settings: Map<String, Value>,
    profile_state: Value,
    displays: Vec<DisplayInfo>,
    selected_display_index: usize,
    manual_hotkey: ManualHotkeyMachine,
    overlay_focused: bool,
    hotkey_suppressed_for_input_test: bool,
    registered_tauri_accelerators: HashMap<String, String>,
    shortcut_cooldowns: HashMap<String, Instant>,
    manual_hotkey_backend: String,
    manual_hotkey_backend_reason: String,
    keyboard_available: bool,
    keyboard_error: Option<String>,
    assigned_manual_hotkey: Option<String>,
    yomitan_showing: bool,
    lookup_focus_owned: bool,
    startup_hidden: bool,
    pinned: bool,
    text_hover_ignoring: Option<bool>,
    last_ignore_mouse: Option<AppliedIgnoreMouseState>,
    linux_input_regions: Vec<[f64; 4]>,
    linux_game_focused: Option<bool>,
    lookup_polling: bool,
    is_afk: bool,
    last_ocr_activity: Instant,
    magpie_info: Option<MagpieInfo>,
    magpie_scaling_msg: u32,
    magpie_pointer_seq: u64,
    magpie_pointer_pending: Option<(u64, Instant)>,
    magpie_hovering: bool,
    pomodoro: PomodoroState,
    ws2_connected: bool,
    ws1_connected: bool,
    input_server_connected: bool,
    game_state: GameWindowState,
    target_hwnd: Option<u64>,
    last_window_state: Option<Value>,
    last_window_moving: bool,
    last_settled_geometry: Option<(Value, Value, Value)>,
    vn_guide_available: bool,
    vn_guide_choice_click_through: bool,
    vn_guide_hovering: bool,
    vn_guide_scene: Option<String>,
    pending_vn_guide_payload: Option<Value>,
    last_vn_guide_bounds: Option<(i32, i32, u32, u32, u32)>,
    last_vn_guide_hud_snap: Option<Value>,
    last_vn_guide_ignore: Option<Value>,
    vn_guide_drag_origin: Option<VnGuideDragOrigin>,
    active_aux_window: Option<String>,
    custom_page_saved_urls: HashMap<String, String>,
    main_box_shown: bool,
    ws2_tx: Option<mpsc::UnboundedSender<Ws2Outbound>>,
    input_tx: Option<mpsc::UnboundedSender<Value>>,
    active_window_tokens: Vec<String>,
}

impl Default for OverlayInner {
    fn default() -> Self {
        Self {
            running: false,
            dictionary_ready: false,
            manually_disabled: false,
            pending_settings_tab: None,
            pending_settings_focus: false,
            coverage_history: Vec::new(),
            pending_config: Map::new(),
            capture_available: None,
            resize_mode: false,
            navigation_active: false,
            interaction_revealed: false,
            translation_requested: false,
            backend_config: Value::Null,
            pause_sources: Default::default(),
            manual_focus_deadline: None,
            goals_available: false,
            last_text_payload: Value::Null,
            shown_recommendations: Default::default(),
            started_at_ms: None,
            source: "manual".into(),
            worker_gen: 0,
            overlay_data_dir: PathBuf::new(),
            overlay_resources_dir: PathBuf::new(),
            single_port: 7275,
            user_settings: default_user_settings_map(),
            profile_state: json!({
                "enabled": false,
                "activeProfileName": "Default",
                "currentGSMProfileName": "Default",
                "profiles": []
            }),
            displays: Vec::new(),
            selected_display_index: 0,
            manual_hotkey: ManualHotkeyMachine::default(),
            overlay_focused: false,
            hotkey_suppressed_for_input_test: false,
            registered_tauri_accelerators: HashMap::new(),
            shortcut_cooldowns: HashMap::new(),
            manual_hotkey_backend: "input_server".into(),
            manual_hotkey_backend_reason: "idle".into(),
            keyboard_available: true,
            keyboard_error: None,
            assigned_manual_hotkey: None,
            yomitan_showing: false,
            lookup_focus_owned: false,
            startup_hidden: false,
            pinned: false,
            text_hover_ignoring: None,
            last_ignore_mouse: None,
            linux_input_regions: Vec::new(),
            linux_game_focused: None,
            lookup_polling: false,
            is_afk: false,
            last_ocr_activity: Instant::now(),
            magpie_info: None,
            magpie_scaling_msg: 0,
            magpie_pointer_seq: 0,
            magpie_pointer_pending: None,
            magpie_hovering: false,
            pomodoro: PomodoroState {
                enabled: false,
                mode: "work".into(),
                active: false,
                remaining_secs: 25 * 60,
                ..PomodoroState::default()
            },
            ws2_connected: false,
            ws1_connected: false,
            input_server_connected: false,
            game_state: GameWindowState {
                state: "closed".into(),
                ..Default::default()
            },
            target_hwnd: None,
            last_window_state: None,
            last_window_moving: false,
            last_settled_geometry: None,
            vn_guide_available: false,
            vn_guide_choice_click_through: false,
            vn_guide_hovering: false,
            vn_guide_scene: None,
            pending_vn_guide_payload: None,
            last_vn_guide_bounds: None,
            last_vn_guide_hud_snap: None,
            last_vn_guide_ignore: None,
            vn_guide_drag_origin: None,
            active_aux_window: None,
            custom_page_saved_urls: HashMap::new(),
            main_box_shown: false,
            ws2_tx: None,
            input_tx: None,
            active_window_tokens: Vec::new(),
        }
    }
}

#[derive(Clone)]
pub struct OverlayHost {
    inner: Arc<Mutex<OverlayInner>>,
    recent_text_until: watch::Sender<Option<Instant>>,
    reader_switch: Arc<AsyncMutex<()>>,
    lifecycle: Arc<AsyncMutex<()>>,
    vn_guide: Arc<AsyncMutex<Option<VnGuideController>>>,
    vn_catalogue: Arc<AsyncMutex<Option<GuideStore>>>,
    jiten: Arc<Mutex<Option<JitenParseCache>>>,
}

impl Default for OverlayHost {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(OverlayInner::default())),
            recent_text_until: watch::Sender::new(None),
            reader_switch: Arc::new(AsyncMutex::new(())),
            lifecycle: Arc::new(AsyncMutex::new(())),
            vn_guide: Arc::new(AsyncMutex::new(None)),
            vn_catalogue: Arc::new(AsyncMutex::new(None)),
            jiten: Arc::new(Mutex::new(None)),
        }
    }
}

impl OverlayHost {
    fn interaction_active(inner: &OverlayInner) -> bool {
        inner.navigation_active || inner.manual_hotkey.active
    }

    fn reveal_transition(inner: &mut OverlayInner) -> Option<bool> {
        let active = Self::interaction_active(inner);
        if inner.interaction_revealed == active {
            return None;
        }
        inner.interaction_revealed = active;
        Some(active)
    }

    fn focus_neutral_manual_mode(inner: &OverlayInner) -> bool {
        Self::manual_mode(inner)
            && inner.user_settings["manualModeInactiveBehavior"] == "disable-interaction"
            && inner.user_settings["manualModeDisableInteractionFocusOverlay"] != true
    }

    fn reset_interactions_pause_sources(inner: &OverlayInner) -> Vec<String> {
        let keep_texthooker_pause =
            inner.active_aux_window.as_deref() == Some(OVERLAY_TEXTHOOKER_LABEL);
        inner
            .pause_sources
            .iter()
            .filter(|source| !(keep_texthooker_pause && source.as_str() == "texthooker_hotkey"))
            .cloned()
            .collect()
    }

    fn clear_interactions(inner: &mut OverlayInner, reason: InteractionReset) -> Option<bool> {
        if reason != InteractionReset::All
            && (!Self::manual_mode(inner) || !inner.manual_hotkey.active)
        {
            return None;
        }
        if reason == InteractionReset::GameClick
            && (!Self::toggle_mouse_routing(inner) || !Self::mouse_policy(inner).0)
        {
            return None;
        }
        // An interrupted hold must see a real release before key repeat can
        // start another session, even if the user immediately switches back.
        let held = inner.manual_hotkey.key_down || inner.manual_hotkey.blocked_until_release;
        let manual = inner.manual_hotkey.reset() || inner.interaction_revealed;
        inner.manual_hotkey.blocked_until_release = reason != InteractionReset::All && held;
        inner.interaction_revealed = false;
        inner.lookup_polling = false;
        inner.navigation_active = false;
        inner.resize_mode = false;
        inner.yomitan_showing = false;
        inner.lookup_focus_owned = false;
        inner.magpie_hovering = false;
        inner.magpie_pointer_pending = None;
        inner.manual_focus_deadline = None;
        inner.text_hover_ignoring = Some(true);
        Some(manual)
    }

    fn reset_interactions(&self, app: &AppHandle) {
        self.reset_interactions_for(app, InteractionReset::All);
    }

    fn reset_interactions_for(&self, app: &AppHandle, reason: InteractionReset) {
        let (manual, sources, lost_capture) = {
            let mut inner = self.inner.lock().unwrap();
            let Some(manual) = Self::clear_interactions(&mut inner, reason) else {
                return;
            };
            let lost_capture = reason != InteractionReset::All && !Self::capture_available(&inner);
            (
                manual,
                Self::reset_interactions_pause_sources(&inner),
                lost_capture,
            )
        };
        for source in sources {
            self.set_process_pause(&source, false);
        }
        if manual {
            desktop_state::emit_to_window(
                app,
                OVERLAY_MAIN_LABEL,
                "show-overlay-hotkey",
                &[json!(false)],
            );
        }
        desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "overlay-input-reset", &[]);
        desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "magpie-pointer-reset", &[]);
        if lost_capture {
            // A manual interaction can keep an otherwise obscured game visible.
            self.apply_game_visibility(app, true);
        } else {
            self.sync_window_ignore_mouse(app);
        }
    }
    fn show_recommendations(&self, app: &AppHandle, state: &Value) {
        let game = state["game"].as_str().unwrap_or("").trim();
        if game.is_empty() || state["state"] == "closed" {
            return;
        }
        for (needed, preference, dismissed, label, html, title) in [
            (
                state["recommendManualMode"] == true,
                "showManualModeRecommendations",
                "dismissedManualModeGames",
                OVERLAY_REC_MANUAL_LABEL,
                "manual-mode-recommendation.html",
                "Push to Show",
            ),
            (
                state["isExclusiveFullscreen"] == true,
                "showExclusiveFullscreenRecommendations",
                "dismissedFullscreenModeGames",
                OVERLAY_REC_FS_LABEL,
                "fullscreen-mode-recommendation.html",
                "Fullscreen compatibility",
            ),
        ] {
            let should_show = {
                let mut inner = self.inner.lock().unwrap();
                needed
                    && inner.user_settings[preference] != false
                    && !(label == OVERLAY_REC_MANUAL_LABEL && Self::manual_mode(&inner))
                    && !inner.user_settings[dismissed]
                        .as_array()
                        .is_some_and(|games| {
                            games.iter().any(|saved| {
                                saved
                                    .as_str()
                                    .is_some_and(|saved| saved.eq_ignore_ascii_case(game))
                            })
                        })
                    && inner
                        .shown_recommendations
                        .insert(format!("{label}:{}", game.to_lowercase()))
            };
            if should_show {
                let _ = self.open_simple_overlay_dialog(app, label, html, title, 650.0, 680.0);
            }
        }
    }
    pub(crate) fn is_unbacked_scan(payload: &Value) -> bool {
        // Only a fresh, final scan without a backing line can supply a transient mining candidate.
        payload["is_final"] == true
            && payload["coordinates_only"] != true
            && payload["line_id"].is_null()
            && payload["data"].as_array().is_some_and(|rows| {
                rows.iter()
                    .filter_map(|row| row["text"].as_str())
                    .any(|text| !text.trim().is_empty())
            })
    }

    fn build_translate_request(first: &Value, last_text_payload: &Value) -> Value {
        if first.is_object() {
            let mut m = first.as_object().cloned().unwrap_or_default();
            m.insert("type".into(), json!("translate-request"));
            return Value::Object(m);
        }
        let text = last_text_payload["data"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|row| row["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|t| !t.trim().is_empty());
        if let Some(text) = text {
            json!({ "type": "translate-request", "text": text })
        } else {
            json!({ "type": "translate-request" })
        }
    }

    pub(crate) fn observe_native_payload(&self, app: &AppHandle, payload: &Value) {
        if payload["type"] != "word_coordinates" {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        inner.last_text_payload = payload.clone();
        if Self::is_unbacked_scan(payload)
            && !app
                .state::<Arc<crate::mining::MiningService>>()
                .is_enabled()
        {
            if let Some(tx) = &inner.ws2_tx {
                let _ = tx.send(Ws2Outbound::Direct(
                    json!({"type":"native-overlay-result", "data":payload}),
                ));
            }
        }
        drop(inner);
        self.push_offset_data(app);
    }

    fn push_offset_data(&self, app: &AppHandle) {
        if app.get_webview_window(OVERLAY_OFFSET_LABEL).is_none() {
            return;
        }
        let payload = {
            let inner = self.inner.lock().unwrap();
            let display = Self::resolve_display(&inner);
            json!({"textData":inner.last_text_payload, "settings":inner.user_settings,
                "windowBounds":display.map(|d| json!({"width":d.bounds.width,"height":d.bounds.height}))})
        };
        desktop_state::emit_to_window(app, OVERLAY_OFFSET_LABEL, "text-data", &[payload]);
    }

    pub(crate) fn loaded_reader(&self, directory: &std::path::Path) -> Option<String> {
        let inner = self.inner.lock().unwrap();
        if inner.overlay_data_dir.as_os_str().is_empty() || inner.overlay_data_dir != directory {
            return None;
        }
        inner
            .user_settings
            .get("dictionaryReaderSelection")?
            .as_str()
            .map(str::to_owned)
    }

    fn reset_dictionary_attachment(&self, app: &AppHandle) {
        let release = {
            let mut inner = self.inner.lock().unwrap();
            inner.dictionary_ready = false;
            inner.linux_input_regions.clear();
            // Disabling an extension can discard its popup-hidden event.
            // Do not carry the previous reader's mouse ownership into reload.
            inner.yomitan_showing = false;
            inner.lookup_focus_owned = false;
            inner.text_hover_ignoring = Some(true);
            inner.magpie_pointer_pending = None;
            let mode = ManualModeType::from_settings(&inner.user_settings);
            inner.manual_hotkey.popup_closed(mode)
        };
        if release {
            self.emit_manual_hotkey_state(app, false);
        }
        self.sync_window_ignore_mouse(app);
    }

    async fn attach_reader_to_window_locked(
        &self,
        app: &AppHandle,
        dm: &DictionaryManager,
        win: &tauri::WebviewWindow,
        ext: &crate::dictionary_host::LoadedExtension,
        jiten_ext: Option<&crate::dictionary_host::LoadedExtension>,
    ) -> Result<bool, String> {
        let label = win.label().to_string();
        let will_reload = dictionary_host::use_windows_native_extensions()
            && dm.get_home_reader_extension(&label).as_deref() != Some(ext.id.as_str());
        dm.attach_reader_window(app, win, ext).await?;
        if will_reload {
            return Ok(true);
        }
        if !dictionary_host::use_windows_native_extensions() {
            if let Some(jiten_ext) = jiten_ext {
                let url = win.url().map_err(|e| e.to_string())?;
                win.eval(dm.portable_preload_for_window(&label, jiten_ext, url.as_str(), 1))
                    .map_err(|e| e.to_string())?;
                dm.inject_portable_content(app, win, jiten_ext).await?;
            }
        }
        Ok(false)
    }

    async fn attach_dictionary_to_texthooker(&self, app: &AppHandle) -> Result<(), String> {
        let _guard = self.reader_switch.lock().await;
        let Some(win) = app.get_webview_window(OVERLAY_TEXTHOOKER_LABEL) else {
            return Ok(());
        };
        let Ok(url) = win.url() else {
            return Ok(());
        };
        if !is_local_loopback_http_url(&url) {
            return Ok(());
        }
        let dm = app.state::<DictionaryManager>();
        let (reader, ext) = dm.load_selected_extension(app).await?;
        if reader == "hachidori" {
            dm.ensure_hachidori_engine(app, &ext).await?;
        }
        let jiten = self.inner.lock().unwrap().user_settings["enableJitenReader"] == true;
        let jiten_ext = if jiten && !dictionary_host::use_windows_native_extensions() {
            Some(dm.load_jiten_extension(app).await?)
        } else {
            None
        };
        let _ = self
            .attach_reader_to_window_locked(app, &dm, &win, &ext, jiten_ext.as_ref())
            .await?;
        Ok(())
    }

    async fn attach_selected_dictionary(&self, app: &AppHandle) -> Result<(), String> {
        let dm = app.state::<DictionaryManager>();
        let (reader, ext) = dm.load_selected_extension(app).await?;
        if reader == "hachidori" {
            dm.ensure_hachidori_engine(app, &ext).await?;
        }
        if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
            dm.attach_reader_window(app, &win, &ext).await?;
        }
        if let Some(win) = app.get_webview_window(OVERLAY_TEXTHOOKER_LABEL) {
            if win.url().is_ok_and(|url| is_local_loopback_http_url(&url)) {
                let _ = dm.attach_reader_window(app, &win, &ext).await;
            }
        }
        Ok(())
    }

    pub async fn reload_browser_dictionary(
        &self,
        app: &AppHandle,
        reader: &str,
    ) -> Result<(), String> {
        let _guard = self.reader_switch.lock().await;
        if !dictionary_host::use_windows_native_extensions()
            || dictionary_host::reader_selection(app, &dictionary_host::overlay_data_path(app)) != reader
        {
            return Ok(());
        }

        self.reset_dictionary_attachment(app);
        // The previous extension may have been disabled during a failed switch.
        // Reload its documents on rollback even when the extension ID matches.
        app.state::<DictionaryManager>()
            .invalidate_reader_attachments();
        self.attach_selected_dictionary(app).await?;
        self.push_preload_settings(app);
        self.push_settings_to_main(app);
        desktop_state::emit_to_desktop_windows(app, "dictionary-library-changed", &[]);
        Ok(())
    }

    async fn refresh_dictionary(&self, app: &AppHandle, previous: String) -> Result<(), String> {
        let _guard = self.reader_switch.lock().await;
        self.reset_dictionary_attachment(app);
        desktop_state::emit_to_desktop_windows(app, "dictionary-reader-switching", &[json!(true)]);
        let result = self.attach_selected_dictionary(app).await;
        if let Err(error) = &result {
            {
                let mut inner = self.inner.lock().unwrap();
                inner
                    .user_settings
                    .insert("dictionaryReaderSelection".into(), json!(previous));
                Self::persist_user_settings_locked(&inner);
            }
            let _ = self.attach_selected_dictionary(app).await;
            crate::desktop_log::error(app, "overlay", format!("Reader switch failed: {error}"));
        }
        self.push_preload_settings(app);
        self.push_settings_to_main(app);
        app.state::<crate::reader_service::characters::Updates>().changed(None);
        desktop_state::emit_to_desktop_windows(app, "dictionary-reader-switching", &[json!(false)]);
        if let Err(error) = &result {
            desktop_state::emit_to_desktop_windows(app, "dictionary-reader-error", &[json!(error)]);
        }
        result
    }
    fn set_process_pause(&self, source: &str, paused: bool) {
        let mut inner = self.inner.lock().unwrap();
        if paused {
            if !inner.ws2_connected
                || !inner.pause_sources.insert(source.into())
            {
                return;
            }
        } else if !inner.pause_sources.remove(source) {
            return;
        }
        if let Some(tx) = &inner.ws2_tx {
            let _ = tx.send(Ws2Outbound::Direct(json!({"type":"process-pause-request",
                "action":if paused { "pause" } else { "resume" }, "source":source})));
        }
    }

    fn game_focus_request(inner: &OverlayInner) -> Value {
        json!({"type":"restore-focus-request","expected_target_hwnd":inner.target_hwnd})
    }

    fn restore_game_focus(&self, app: &AppHandle) {
        let (request, macos_pid) = {
            let inner = self.inner.lock().unwrap();
            (Self::game_focus_request(&inner), inner.game_state.pid)
        };
        #[cfg(target_os = "macos")]
        if let Some(pid) = macos_pid.filter(|&pid| pid != 0) {
            let _ = window_platform::activate_pid(pid);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = macos_pid;
        self.deliver_game_input(app, request);
    }

    fn overlay_focus_return(&self, window: &tauri::WebviewWindow) -> Option<Value> {
        if window.label() != OVERLAY_MAIN_LABEL || !window_platform::is_foreground_window(window) {
            return None;
        }
        let inner = self.inner.lock().unwrap();
        (inner.active_aux_window.is_none()
            && matches!(inner.game_state.state.as_str(), "active" | "background" | "obscured"))
            .then(|| Self::game_focus_request(&inner))
    }

    #[cfg(any(windows, test))]
    fn left_manual_overlay(inner: &OverlayInner, from: u64, to: u64, overlay: u64) -> bool {
        if to == overlay
            || from == to
            || to == 0
            || inner
                .magpie_info
                .as_ref()
                .is_some_and(|info| info.hwnd == to)
        {
            return false;
        }
        // A monitor capture can lack a target HWND. Returning to the game
        // from the overlay also ends the session, except for controller input.
        if inner.target_hwnd == Some(to) || inner.manual_hotkey.activation_window == to {
            return from == overlay && !inner.navigation_active;
        }
        // The game can already be in the background. A rapid Alt+Tab may
        // also pass through another window before the hook consumer runs.
        true
    }

    #[cfg(windows)]
    pub(crate) fn foreground_changed(&self, app: &AppHandle, from: u64, to: u64) {
        {
            let inner = self.inner.lock().unwrap();
            if !inner.manual_hotkey.active || !Self::manual_mode(&inner) {
                return;
            }
        }
        let Some(overlay) = app
            .get_webview_window(OVERLAY_MAIN_LABEL)
            .and_then(|w| w.hwnd().ok())
        else {
            return;
        };
        let overlay = overlay.0 as usize as u64;
        let left = {
            let mut inner = self.inner.lock().unwrap();
            if !window_platform::is_capture_target_focused(to) {
                return;
            }
            inner.overlay_focused = to == overlay;
            Self::left_manual_overlay(&inner, from, to, overlay)
        };
        if left {
            self.reset_interactions_for(app, InteractionReset::FocusLost);
        }
    }

    pub(crate) fn restore_after_confirmation(&self, app: &AppHandle, previous: &str) -> bool {
        let active_aux_window = self.inner.lock().unwrap().active_aux_window.clone();
        if let Some(aux_label) = active_aux_window {
            if let Some(window) = app.get_webview_window(&aux_label) {
                if window.is_visible().unwrap_or(false) {
                    let _ = desktop_state::focus_window(&window);
                    return true;
                }
            }
        }
        if app.get_webview_window(OVERLAY_MAIN_LABEL).is_none() {
            return false;
        }
        #[cfg(windows)]
        {
            let return_overlay = {
                let inner = self.inner.lock().unwrap();
                inner.navigation_active && Self::capture_available(&inner)
            };
            if return_overlay {
                if let Some(window) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                    if window
                        .hwnd()
                        .is_ok_and(|hwnd| previous == (hwnd.0 as usize).to_string())
                    {
                        let _ = window.set_focusable(true);
                        let _ = window_platform::apply(&window, "focus", &Value::Null);
                        return true;
                    }
                }
            }
        }
        #[cfg(not(windows))]
        let _ = previous;
        self.restore_game_focus(app);
        true
    }

    fn deliver_game_input(&self, _app: &AppHandle, message: Value) {
        #[cfg(windows)]
        if let Some(obs) = _app.try_state::<crate::obs::Obs>() {
            let obs = obs.inner().clone();
            let Some(request) = obs.overlay_input_request(&message) else {
                return;
            };
            tauri::async_runtime::spawn(async move {
                let _ = obs.target_input(&request).await;
            });
            return;
        }
        if let Some(tx) = &self.inner.lock().unwrap().ws2_tx {
            let _ = tx.send(Ws2Outbound::Direct(message));
        }
    }

    fn forward_game_input(&self, channel: &str, first: &Value, deliver: impl FnOnce(Value)) {
        let inner = self.inner.lock().unwrap();
        // Forward bindings also advance the game while overlay navigation is idle.
        if inner.user_settings["gamepadEnabled"] != true
            || !Self::capture_available(&inner)
            || inner.hotkey_suppressed_for_input_test
            || !inner.ws2_connected
        {
            return;
        }
        let key = if channel == "gamepad-forward-enter" {
            Some("enter")
        } else {
            first.as_str()
        };
        if channel != "gamepad-forward-click"
            && !key.is_some_and(|key| matches!(key, "enter" | "space" | "ctrl" | "escape"))
        {
            return;
        }
        let message = json!({
                "type": if channel == "gamepad-forward-click" { "send-click-request" } else { "send-key-request" },
                "key": key, "source": "gamepad", "activateWindow": true,
                "targetPid": inner.game_state.pid, "expected_target_hwnd": inner.target_hwnd,
        });
        drop(inner);
        deliver(message);
    }

    fn finish_manual_focus(&self, app: &AppHandle) {
        let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) else {
            return;
        };
        #[cfg(windows)]
        let overlay = win.hwnd().map_or(0, |hwnd| hwnd.0 as usize as u64);
        let mut inner = self.inner.lock().unwrap();
        if inner.manual_focus_deadline.take().is_none()
            || !Self::capture_available(&inner)
            || !Self::interaction_active(&inner)
        {
            return;
        }
        // A snapshot can finish before the foreground hook catches up.
        #[cfg(windows)]
        if inner.manual_hotkey.active {
            let current = window_platform::foreground_window_id();
            if current == 0 {
                return;
            }
            if Self::left_manual_overlay(
                &inner,
                inner.manual_hotkey.activation_window,
                current,
                overlay,
            ) {
                drop(inner);
                self.reset_interactions_for(app, InteractionReset::FocusLost);
                return;
            }
        }
        drop(inner);
        let _ = win.set_focusable(true);
        let _ = window_platform::apply(&win, "focus", &Value::Null);
    }

    fn set_navigation(&self, app: &AppHandle, active: bool) {
        let active = {
            let mut inner = self.inner.lock().unwrap();
            let active = active
                && Self::capture_available(&inner)
                && inner.user_settings["gamepadEnabled"] == true;
            if inner.navigation_active == active {
                return;
            }
            inner.navigation_active = active;
            active
        };
        self.set_process_pause("gamepad_navigation", active);
        if active {
            self.wake_activity(app);
            self.sync_game_visibility(app);
            if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                let _ = window_platform::apply(&win, "moveTop", &Value::Null);
            }
        } else {
            // A navigation exit ends the manual session too. Duplicate exit
            // signals return above so they cannot clear a new activation.
            self.inner.lock().unwrap().manual_hotkey.reset();
            self.set_process_pause("manual_hotkey", false);
            self.set_process_pause("gamepad_manual_pause", false);
            desktop_state::emit_to_window(
                app,
                OVERLAY_MAIN_LABEL,
                "gamepad-pause-state",
                &[json!({"paused":false})],
            );
        }
        self.sync_interaction_reveal(app, "controller-navigation");
        self.sync_window_ignore_mouse(app);
    }
    // GTK otherwise waits for a separate UI event for every shortcut and menu
    // item. Finish each update in one UI turn before reporting activation.
    fn update_on_main_thread(&self, app: &AppHandle, update: fn(&Self, &AppHandle)) {
        let host = self.clone();
        let handle = app.clone();
        let (done, finished) = std::sync::mpsc::channel();
        if let Err(error) = app.run_on_main_thread(move || {
            update(&host, &handle);
            let _ = done.send(());
        }) {
            crate::desktop_log::warn(app, "overlay", format!("Could not update desktop controls: {error}"));
        } else if let Err(error) = finished.recv() {
            crate::desktop_log::warn(app, "overlay", format!("Desktop controls update interrupted: {error}"));
        }
    }

    pub(crate) fn refresh_tray(&self, app: &AppHandle) {
        self.update_on_main_thread(app, Self::refresh_tray_on_main);
    }

    fn refresh_tray_on_main(&self, app: &AppHandle) {
        let (settings, running) = {
            let inner = self.inner.lock().unwrap();
            (inner.user_settings.clone(), inner.running)
        };
        if let Err(error) = crate::overlay_tray::refresh(app, &settings, running) {
            crate::desktop_log::warn(app, "overlay", format!("Tray: {error}"));
        }
    }

    pub async fn handle_tray_action(&self, app: &AppHandle, action: &str) {
        match action {
            "settings" => {
                let _ = self.open_settings(app, None).await;
            }
            "dictionary" => self.open_dictionary_settings(app, false),
            "jiten" => self.open_dictionary_settings(app, true),
            "stop" => {
                let _ = self.set_enabled(app, false).await;
            }
            "toggleWindowHotkey" => self.dispatch_app_hotkey(app, action),
            "pomodoro-toggle" | "pomodoro-reset" => {
                let mut inner = self.inner.lock().unwrap();
                inner.pomodoro.started = true;
                inner.pomodoro.last_tick = None;
                if action == "pomodoro-reset" {
                    inner.pomodoro.active = false;
                    inner.pomodoro.mode = "work".into();
                    inner.pomodoro.remaining_secs = inner.user_settings["pomodoroWorkMinutes"]
                        .as_i64()
                        .unwrap_or(25)
                        * 60;
                } else if inner.pomodoro.enabled {
                    inner.pomodoro.active = !inner.pomodoro.active;
                }
                drop(inner);
                self.emit_pomodoro_state(app);
            }
            "manualMode" | "showFurigana" | "showTextIndicators" | "fadeTextIndicators"
            | "pomodoroEnabled" | "pomodoroAutoStart" => {
                let enabled = self
                    .inner
                    .lock()
                    .unwrap()
                    .user_settings
                    .get(action)
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.apply_setting_updates(
                    app,
                    Map::from_iter([(action.into(), json!(!enabled))]),
                    false,
                );
            }
            _ => {}
        }
    }
    fn capture_available(inner: &OverlayInner) -> bool {
        inner.active_aux_window.is_none()
            && inner.capture_available != Some(false)
            && inner.linux_game_focused != Some(false)
            && (matches!(inner.game_state.state.as_str(), "active" | "background")
                || (inner.game_state.state == "obscured"
                    && (inner.yomitan_showing
                        || inner.navigation_active
                        || inner.manual_hotkey.active
                        || inner.magpie_info.as_ref().is_some_and(source_focused))))
    }

    fn can_show_main_overlay(inner: &OverlayInner) -> bool {
        inner.running && Self::capture_available(inner) && !inner.is_afk && !inner.startup_hidden
    }

    fn set_capture_available(inner: &mut OverlayInner, available: bool) {
        inner.capture_available = Some(available);
        // Hide on startup applies to the waiting window. The first usable game
        // capture must reveal the automatic overlay even before any text arrives.
        if inner.startup_hidden
            && available
            && !Self::manual_mode(inner)
            && matches!(inner.game_state.state.as_str(), "active" | "background")
        {
            inner.startup_hidden = false;
        }
    }

    fn manual_mode(inner: &OverlayInner) -> bool {
        resolve_effective_platform(&inner.user_settings) == "darwin"
            || inner
                .user_settings
                .get("manualMode")
                .and_then(Value::as_bool)
                == Some(true)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn linux_automatic_enabled(&self) -> bool {
        Self::linux_automatic(&self.inner.lock().unwrap())
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn update_linux_game_focus(&self, app: &AppHandle, focused: Option<bool>) {
        let mut inner = self.inner.lock().unwrap();
        // The overlay is part of the game interaction while it owns focus.
        // Hiding it at that point returns focus to the game and remaps it,
        // which can make a regular Wayland toplevel flash repeatedly.
        let focused = focused
            .filter(|_| Self::linux_automatic(&inner))
            .map(|active| active || inner.overlay_focused);
        if inner.linux_game_focused != focused {
            inner.linux_game_focused = focused;
            drop(inner);
            self.sync_game_visibility(app);
        }
    }

    fn linux_automatic(inner: &OverlayInner) -> bool {
        cfg!(target_os = "linux")
            && resolve_effective_platform(&inner.user_settings) == "linux"
            && !Self::manual_mode(inner)
    }

    fn linux_uses_regions(inner: &OverlayInner) -> bool {
        // Wayland does not expose the cursor outside our input surface.
        Self::linux_automatic(inner)
            || (window_platform::is_wayland_session()
                && resolve_effective_platform(&inner.user_settings) == "linux"
                && Self::manual_mode(inner)
                && ManualModeType::from_settings(&inner.user_settings) == ManualModeType::Toggle)
    }

    fn toggle_mouse_routing(inner: &OverlayInner) -> bool {
        inner.manual_hotkey.active
            && Self::manual_mode(inner)
            && !inner.resize_mode
            && !inner.navigation_active
            && ManualModeType::from_settings(&inner.user_settings) == ManualModeType::Toggle
    }

    fn routes_text_hover(inner: &OverlayInner) -> bool {
        Self::capture_available(inner)
            && (!Self::manual_mode(inner) || Self::toggle_mouse_routing(inner))
            && !inner.resize_mode
            && !inner.navigation_active
    }

    fn mouse_policy(inner: &OverlayInner) -> (bool, bool) {
        if !Self::capture_available(inner) || inner.is_afk {
            return (true, false);
        }
        if Self::linux_automatic(inner) {
            // Scrolling or clicking a dictionary card keeps the keyboard in
            // the game unless the user explicitly requests focus for lookups.
            return (false, inner.resize_mode || inner.navigation_active || inner.lookup_focus_owned);
        }
        let manual = Self::manual_mode(inner);
        if inner.resize_mode
            || (inner.pinned && !manual)
            || inner.navigation_active
            || (inner.yomitan_showing && !Self::routes_text_hover(inner))
        {
            return (false, true);
        }
        if manual && !Self::toggle_mouse_routing(inner) {
            let active = inner.manual_hotkey.active;
            return (!active, active && !Self::focus_neutral_manual_mode(inner));
        }
        let ignore = if Self::linux_uses_regions(inner) {
            false
        } else if inner.magpie_info.is_some() && Self::routes_text_hover(inner) {
            !inner.magpie_hovering
        } else {
            inner.text_hover_ignoring.unwrap_or(true)
        };
        (
            ignore,
            (manual && !Self::focus_neutral_manual_mode(inner))
                || inner.lookup_focus_owned
                || (!ignore && (inner.navigation_active || inner.yomitan_showing)),
        )
    }

    fn text_click_through(inner: &OverlayInner) -> bool {
        inner.vn_guide_choice_click_through
            || (!Self::manual_mode(inner) && inner.user_settings["textHoverClickThrough"] == true)
    }

    fn clickthrough_polling_enabled(inner: &OverlayInner) -> bool {
        !inner.pinned && Self::routes_text_hover(inner) && Self::text_click_through(inner)
    }

    #[cfg(windows)]
    pub(crate) fn recent_text_deadline(&self) -> watch::Receiver<Option<Instant>> {
        self.recent_text_until.subscribe()
    }

    fn request_or_toggle_translation(&self, app: &AppHandle) -> Result<(), String> {
        let event = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.ws2_connected {
                return Err("GSM is disconnected".into());
            }
            if inner.translation_requested {
                "toggle-translation-visibility"
            } else {
                inner.translation_requested = true;
                "request-block-translation"
            }
        };
        desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, event, &[]);
        Ok(())
    }

    fn wake_activity(&self, app: &AppHandle) {
        let was_afk = {
            let mut inner = self.inner.lock().unwrap();
            inner.last_ocr_activity = Instant::now();
            let hidden = std::mem::replace(&mut inner.startup_hidden, false);
            std::mem::replace(&mut inner.is_afk, false) || hidden
        };
        if was_afk {
            desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "afk-hide", &[json!(false)]);
            self.sync_game_visibility(app);
        }
    }
    fn http_client(app: &AppHandle) -> reqwest::Client {
        app.try_state::<DesktopState>()
            .map(|d| d.http.clone())
            .unwrap_or_default()
    }

    pub(crate) fn jiten_cache(&self, app: &AppHandle) -> JitenParseCache {
        let mut g = self.jiten.lock().unwrap();
        g.get_or_insert_with(|| JitenParseCache::new(Self::http_client(app)))
            .clone()
    }

    async fn ensure_vn_guide_initialized(&self, app: &AppHandle) {
        let data_dir = {
            self.ensure_loaded(app);
            self.inner.lock().unwrap().overlay_data_dir.clone()
        };
        let mut guard = self.vn_guide.lock().await;
        if guard.is_none() {
            *guard = Some(VnGuideController::new(Self::http_client(app), &data_dir));
        }
    }

    fn ensure_loaded(&self, app: &AppHandle) {
        if !self
            .inner
            .lock()
            .unwrap()
            .overlay_data_dir
            .as_os_str()
            .is_empty()
        {
            return;
        }
        // Monitor enumeration can dispatch to the UI thread. Never hold the host
        // mutex while waiting for it: native input callbacks use the same mutex.
        let displays = collect_displays(app);
        let mut inner = self.inner.lock().unwrap();
        if !inner.overlay_data_dir.as_os_str().is_empty() {
            return;
        }
        let data_dir = overlay_data_path(app);
        let resources_dir = overlay_resources_root(app);
        let app_root = app
            .try_state::<DesktopState>()
            .map(|d| d.app_root.clone())
            .unwrap_or_else(|| PathBuf::from("."));
        let cfg_path = app
            .try_state::<crate::settings::Settings>()
            .map(|s| s.paths.active.join("config.json"))
            .unwrap_or_else(|| app_root.join("config.json"));
        let single_port = get_configured_single_port(&cfg_path);

        let mut settings = load_settings_from_disk(&data_dir, single_port);
        inner.pending_config = settings
            .remove("pendingGsmOverlayConfig")
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        let _ = resolve_hotkey_conflicts(&mut settings);
        let pinned = settings
            .get("pinned")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let pomo_enabled = settings
            .get("pomodoroEnabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let pomo_mins = settings
            .get("pomodoroWorkMinutes")
            .and_then(Value::as_i64)
            .unwrap_or(25)
            .clamp(1, 180);

        #[cfg(windows)]
        if let Some(obs) = app.try_state::<crate::obs::Obs>() {
            obs.set_window_coverage_exclusions(
                settings["windowCoverageExclusions"].as_str().unwrap_or_default(),
            );
        }
        inner.overlay_data_dir = data_dir;
        inner.overlay_resources_dir = resources_dir;
        inner.single_port = single_port;
        inner.user_settings = settings;
        inner.pinned = pinned;
        inner.pomodoro = PomodoroState {
            enabled: pomo_enabled,
            mode: "work".into(),
            active: false,
            remaining_secs: pomo_mins * 60,
            ..PomodoroState::default()
        };
        inner.displays = displays;
        let idx = inner
            .user_settings
            .get("monitor_to_capture")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        inner.selected_display_index = if idx < inner.displays.len() { idx } else { 0 };
        inner.magpie_scaling_msg = register_magpie_scaling_message();
    }

    fn mount_overlay_assets(&self, app: &AppHandle) -> Result<String, String> {
        let resources_dir = {
            self.ensure_loaded(app);
            self.inner.lock().unwrap().overlay_resources_dir.clone()
        };
        if let Some(desktop) = app.try_state::<DesktopState>() {
            desktop.assets.mount(OVERLAY_ASSET_PREFIX, &resources_dir)?;
        }
        Ok(format!(
            "{}/{OVERLAY_ASSET_PREFIX}/",
            crate::assets::origin()
        ))
    }

    fn register_window_access(&self, app: &AppHandle, label: &str, scope: &str) -> String {
        let token = generate_window_token();
        if let Some(desktop) = app.try_state::<DesktopState>() {
            desktop.register_window_with_token(label, scope, token.clone());
        }
        let mut inner = self.inner.lock().unwrap();
        if !inner.active_window_tokens.contains(&label.to_string()) {
            inner.active_window_tokens.push(label.to_string());
        }
        token
    }

    pub fn unregister_window_access(&self, app: &AppHandle, label: &str) {
        if let Some(desktop) = app.try_state::<DesktopState>() {
            desktop.unregister_window(label);
        }
        self.inner
            .lock()
            .unwrap()
            .active_window_tokens
            .retain(|l| l != label);
    }

    pub fn status(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        json!({
            "isRunning": inner.running,
            "dictionaryReady": inner.dictionary_ready,
            "pid": Value::Null,
            "source": inner.source,
            "phase": if inner.running { "running" } else { "stopped" },
            "startedAt": inner.started_at_ms,
        })
    }

    pub async fn set_enabled(&self, app: &AppHandle, enabled: bool) -> Result<Value, String> {
        self.inner.lock().unwrap().manually_disabled = !enabled;
        if enabled {
            self.start(app, None, "manual").await?;
        } else {
            self.stop(app).await;
        }
        let mut s = self.status();
        if let Some(obj) = s.as_object_mut() {
            obj.insert("success".into(), json!(true));
        }
        Ok(s)
    }

    pub async fn auto_overlay_sync(
        &self,
        app: &AppHandle,
        should_run: bool,
    ) -> Result<Value, String> {
        if should_run {
            let needs_start = {
                let mut inner = self.inner.lock().unwrap();
                if inner.manually_disabled {
                    false
                } else if inner.running {
                    if inner.source == "startup" {
                        inner.source = "auto-launcher".into();
                    }
                    false
                } else {
                    true
                }
            };
            if needs_start {
                self.start(app, None, "auto-launcher").await?;
            }
        } else {
            let should_stop = {
                let inner = self.inner.lock().unwrap();
                inner.running && inner.source == "auto-launcher"
            };
            if should_stop {
                self.stop(app).await;
            }
        }
        Ok(self.status())
    }

    /// Prepare presentation without activating capture, sockets, hotkeys or tray.
    pub async fn prepare(&self, app: &AppHandle) -> Result<(), String> {
        let _lifecycle = self.lifecycle.lock().await;
        self.ensure_loaded(app);
        self.ensure_main_window(app).await
    }

    pub async fn start(
        &self,
        app: &AppHandle,
        show_startup_override: Option<bool>,
        source: &str,
    ) -> Result<bool, String> {
        let _lifecycle = self.lifecycle.lock().await;
        self.ensure_loaded(app);
        self.mount_overlay_assets(app)?;
        {
            let inner = self.inner.lock().unwrap();
            if inner.running {
                drop(inner);
                self.sync_game_visibility(app);
                return Ok(true);
            }
            if inner.manually_disabled && matches!(source, "auto-launcher" | "startup") {
                return Ok(false);
            }
        }

        let displays = collect_displays(app);
        let gen = {
            let mut inner = self.inner.lock().unwrap();
            inner.running = true;
            inner.started_at_ms = Some(now_ms());
            inner.source = source.to_string();
            inner.worker_gen = inner.worker_gen.saturating_add(1);
            inner.displays = displays;
            inner.last_ocr_activity = Instant::now();
            inner.is_afk = false;
            inner.startup_hidden = inner.user_settings["hideOverlayOnStartup"] == true;
            inner.worker_gen
        };

        if let Err(error) = self.ensure_main_window(app).await {
            self.stop_inner(app).await;
            return Err(error);
        }
        self.push_display_info(app);
        self.push_settings_to_main(app);
        self.sync_game_visibility(app);
        self.sync_window_ignore_mouse(app);
        let guide_app = app.clone();
        let guide_host = self.clone();
        tauri::async_runtime::spawn(async move {
            if guide_host.inner.lock().unwrap().worker_gen == gen {
                guide_host.reconfigure_vn_guide(&guide_app, false).await;
            }
        });

        // Spawn WS2 gateway, InputServer client, AFK/Pomodoro timer, and Magpie loop
        self.spawn_ws2_worker(app.clone(), gen);
        self.spawn_ws1_worker(app.clone(), gen);
        self.spawn_input_server_worker(app.clone(), gen);
        self.spawn_maintenance_worker(app.clone(), gen);
        self.spawn_session_worker(app.clone(), gen);
        self.spawn_magpie_worker(app.clone(), gen);

        self.sync_all_hotkeys(app);

        let (show_startup, open_settings, open_textfeed) = {
            let inner = self.inner.lock().unwrap();
            (
                show_startup_override.unwrap_or(
                    inner
                        .user_settings
                        .get("showMainBoxStartupWarning")
                        .and_then(Value::as_bool)
                        == Some(true)
                        && !inner
                            .user_settings
                            .get("mainBoxStartupWarningAcknowledged")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                ),
                inner.user_settings["openSettingsOnStartup"] == true,
                inner.user_settings["openTexthookerOnStartup"] == true,
            )
        };
        if open_settings {
            self.open_settings(app, None).await?;
        }
        if open_textfeed {
            self.open_texthooker(app)?;
        }
        if show_startup {
            let _ = self.open_simple_overlay_dialog(
                app,
                OVERLAY_STARTUP_LABEL,
                "startup-notification.html",
                "GSM Overlay Ready",
                460.0,
                320.0,
            );
        }

        self.refresh_tray(app);
        tray::refresh_presentation(app);
        crate::activity_feed::overlay_state_changed(app, true);
        desktop_state::emit_to_desktop_windows(app, "overlay-status-changed", &[self.status()]);
        Ok(true)
    }

    pub async fn stop(&self, app: &AppHandle) {
        let _lifecycle = self.lifecycle.lock().await;
        self.stop_inner(app).await;
    }

    async fn stop_inner(&self, app: &AppHandle) {
        let sources: Vec<String> = self
            .inner
            .lock()
            .unwrap()
            .pause_sources
            .iter()
            .cloned()
            .collect();
        if !sources.is_empty() {
            let url = self.inner.lock().unwrap().user_settings["weburl2"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            let release = async {
                let (mut socket, _) = connect_async(url).await.map_err(|e| e.to_string())?;
                for source in &sources {
                    socket.send(Message::Text(json!({"type":"process-pause-request","action":"resume","source":source}).to_string().into())).await.map_err(|e| e.to_string())?;
                }
                socket.close(None).await.map_err(|e| e.to_string())
            };
            if !matches!(
                tokio::time::timeout(Duration::from_secs(2), release).await,
                Ok(Ok(()))
            ) {
                crate::desktop_log::warn(
                    app,
                    "overlay",
                    "Could not confirm release of overlay pause sources before shutdown",
                );
            }
        }
        for source in sources {
            self.set_process_pause(&source, false);
        }
        if let Some(request) = app.get_webview_window(OVERLAY_MAIN_LABEL)
            .and_then(|window| self.overlay_focus_return(&window))
        {
            self.deliver_game_input(app, request);
        }
        {
            let mut inner = self.inner.lock().unwrap();
            if !inner.running {
                return;
            }
            inner.running = false;
            self.recent_text_until.send_replace(None);
            inner.coverage_history.clear();
            inner.source.clear();
            inner.started_at_ms = None;
            inner.worker_gen = inner.worker_gen.saturating_add(1);
            inner.ws2_tx = None;
            inner.input_tx = None;
            inner.ws2_connected = false;
            inner.ws1_connected = false;
            inner.input_server_connected = false;
            inner.magpie_info = None;
            inner.magpie_hovering = false;
            inner.magpie_pointer_pending = None;
            inner.yomitan_showing = false;
            inner.text_hover_ignoring = None;
            inner.linux_input_regions.clear();
            inner.linux_game_focused = None;
            inner.lookup_polling = false;
            inner.target_hwnd = None;
            inner.last_window_state = None;
            inner.last_window_moving = false;
            inner.last_settled_geometry = None;
            inner.manual_hotkey.reset();
            inner.overlay_focused = false;
            inner.capture_available = None;
            inner.vn_guide_available = false;
            inner.vn_guide_choice_click_through = false;
            inner.vn_guide_hovering = false;
            inner.pending_vn_guide_payload = None;
            inner.last_vn_guide_bounds = None;
            inner.vn_guide_drag_origin = None;
            inner.active_aux_window = None;
            inner.navigation_active = false;
            inner.resize_mode = false;
            inner.manual_focus_deadline = None;
            inner.game_state = GameWindowState {
                state: "closed".into(),
                ..Default::default()
            };
        }

        if let Some(ctrl) = self.vn_guide.lock().await.as_mut() {
            ctrl.set_available(false, None);
        }
        self.unregister_all_tauri_shortcuts(app);
        if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
            let _ = overlay.command(OVERLAY_MAIN_LABEL, json!({ "action": "stop" }));
        }

        // Reuse the view for quick toggles, then release presentation if unused.
        crate::overlay::clear(app, OVERLAY_MAIN_LABEL);
        self.reset_interactions(app);
        self.sync_game_visibility(app);
        self.sync_window_ignore_mouse(app);
        for label in [
            OVERLAY_SETTINGS_LABEL,
            OVERLAY_OFFSET_LABEL,
            OVERLAY_STARTUP_LABEL,
            OVERLAY_REC_MANUAL_LABEL,
            OVERLAY_REC_FS_LABEL,
            OVERLAY_VN_GUIDE_LABEL,
            OVERLAY_CUSTOM_PAGE_LABEL,
            OVERLAY_TEXTHOOKER_LABEL,
        ] {
            if let Some(win) = app.get_webview_window(label) {
                let _ = win.destroy();
            }
            self.unregister_window_access(app, label);
            if label == OVERLAY_TEXTHOOKER_LABEL {
                app.state::<DictionaryManager>()
                    .clear_window_content_contexts(label);
            }
        }

        self.refresh_tray(app);
        tray::refresh_presentation(app);
        crate::activity_feed::overlay_state_changed(app, false);
        desktop_state::emit_to_desktop_windows(app, "overlay-status-changed", &[self.status()]);
        let host = self.clone();
        let handle = app.clone();
        let generation = self.inner.lock().unwrap().worker_gen;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(30)).await;
            host.release_idle_view(&handle, generation).await;
        });
    }

    async fn release_idle_view(&self, app: &AppHandle, generation: u64) {
        let _lifecycle = self.lifecycle.lock().await;
        let _reader = self.reader_switch.lock().await;
        {
            let inner = self.inner.lock().unwrap();
            if inner.running || inner.worker_gen != generation {
                return;
            }
        }
        if let Some(window) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
            if let Err(error) = window.destroy() {
                crate::desktop_log::warn(
                    app,
                    "memory",
                    format!("Could not release idle overlay: {error}"),
                );
                return;
            }
            // Destruction is queued. Keep start serialized until its old label
            // and attachment bookkeeping are gone.
            for _ in 0..250 {
                if app.get_webview_window(OVERLAY_MAIN_LABEL).is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            if app.get_webview_window(OVERLAY_MAIN_LABEL).is_some() {
                return;
            }
        }
        app.state::<DictionaryManager>()
            .forget_window(app, OVERLAY_MAIN_LABEL);
        self.unregister_window_access(app, OVERLAY_MAIN_LABEL);
        let mut inner = self.inner.lock().unwrap();
        inner.dictionary_ready = false;
        inner.last_text_payload = Value::Null;
    }

    pub fn shutdown(&self, app: &AppHandle) {
        let mut inner = self.inner.lock().unwrap();
        inner.running = false;
        inner.worker_gen = inner.worker_gen.saturating_add(1);
        inner.ws2_tx = None;
        inner.input_tx = None;
        drop(inner);
        if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
            let _ = overlay.command(OVERLAY_MAIN_LABEL, json!({ "action": "stop" }));
        }
        self.unregister_all_tauri_shortcuts(app);
    }

    fn display_physical_bounds(display: &DisplayInfo) -> (i32, i32, u32, u32) {
        (
            display.physical_bounds.x.round() as i32,
            display.physical_bounds.y.round() as i32,
            display.physical_bounds.width.round().max(1.0) as u32,
            display.physical_bounds.height.round().max(1.0) as u32,
        )
    }

    fn display_physical_bounds_json(display: &DisplayInfo) -> Value {
        let (left, top, width, height) = Self::display_physical_bounds(display);
        json!({ "left": left, "top": top, "width": width, "height": height })
    }

    fn display_bounds_monitor_id(display: &DisplayInfo) -> String {
        let (left, top, width, height) = Self::display_physical_bounds(display);
        format!("bounds:{left}:{top}:{width}:{height}")
    }

    fn display_for_bounds<'a>(displays: &'a [DisplayInfo], bounds: &Value) -> Option<&'a DisplayInfo> {
        // mss, xcap and Tauri have different monitor IDs and enumeration orders.
        displays.iter().find(|display| {
            bounds["left"].as_f64() == Some(display.physical_bounds.x)
                && bounds["top"].as_f64() == Some(display.physical_bounds.y)
                && bounds["width"].as_f64() == Some(display.physical_bounds.width)
                && bounds["height"].as_f64() == Some(display.physical_bounds.height)
        })
    }

    fn has_live_session_monitor_for_platform(
        inner: &OverlayInner,
        windows_session_tracking: bool,
    ) -> bool {
        if !windows_session_tracking {
            return false;
        }
        inner.magpie_info.is_some()
            || inner.last_window_state.as_ref().is_some_and(|ws| {
                !matches!(ws["data"].as_str(), Some("closed" | "minimized"))
                    && ws["overlay_monitor_bounds"].is_object()
            })
    }

    fn has_live_session_monitor(inner: &OverlayInner) -> bool {
        Self::has_live_session_monitor_for_platform(inner, cfg!(windows))
    }

    fn live_session_display_for_platform<'a>(
        inner: &OverlayInner,
        displays: &'a [DisplayInfo],
        windows_session_tracking: bool,
    ) -> Option<&'a DisplayInfo> {
        if !windows_session_tracking {
            return None;
        }
        if inner
            .last_window_state
            .as_ref()
            .is_some_and(|ws| ws["window_moving"] == true)
        {
            return None;
        }
        if let Some(magpie) = inner.magpie_info.as_ref() {
            if let Some(display) = display_for_physical_rect(magpie.window_bounds, displays, None) {
                return Some(display);
            }
        }
        let ws = inner.last_window_state.as_ref()?;
        if matches!(ws["data"].as_str(), Some("closed" | "minimized")) {
            return None;
        }
        let bounds = &ws["overlay_monitor_bounds"];
        if !bounds.is_object() {
            return None;
        }
        Self::display_for_bounds(displays, bounds)
    }

    fn live_session_display<'a>(
        inner: &OverlayInner,
        displays: &'a [DisplayInfo],
    ) -> Option<&'a DisplayInfo> {
        Self::live_session_display_for_platform(inner, displays, cfg!(windows))
    }

    #[cfg(windows)]
    pub(crate) fn monitor_index_for_bounds(&self, bounds: &Value) -> Option<usize> {
        Self::display_for_bounds(&self.inner.lock().unwrap().displays, bounds).map(|d| d.id)
    }

    fn resolve_display(inner: &OverlayInner) -> Option<DisplayInfo> {
        Self::resolve_display_on(inner, &inner.displays)
    }

    fn resolve_display_on(inner: &OverlayInner, displays: &[DisplayInfo]) -> Option<DisplayInfo> {
        if let Some(display) = Self::live_session_display(inner, displays) {
            return Some(display.clone());
        }
        if let Some(display) = inner.user_settings.get("monitor_to_capture_bounds")
            .and_then(|bounds| Self::display_for_bounds(displays, bounds)) {
            return Some(display.clone());
        }
        let monitor_id = inner
            .user_settings
            .get("monitor_to_capture_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let monitor_idx = inner
            .user_settings
            .get("monitor_to_capture")
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
            })
            .unwrap_or(inner.selected_display_index as i64);
        select_target_display(displays, monitor_idx, monitor_id)
    }

    fn texthooker_display(
        inner: &OverlayInner,
        current: &[DisplayInfo],
        game_bounds: &Value,
    ) -> Option<DisplayInfo> {
        // Keep this snapshot local so the monitor worker still detects layout
        // changes and updates the other windows and renderer.
        let displays = if current.is_empty() {
            &inner.displays[..]
        } else {
            current
        };
        Self::display_for_bounds(displays, game_bounds)
            .cloned()
            .or_else(|| Self::resolve_display_on(inner, displays))
    }

    async fn ensure_main_window(&self, app: &AppHandle) -> Result<(), String> {
        if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
            self.position_overlay_window(&win);
            return Ok(());
        }
        self.inner.lock().unwrap().dictionary_ready = false;

        let base_url = self.mount_overlay_assets(app)?;
        let token = self.register_window_access(app, OVERLAY_MAIN_LABEL, "overlay");
        let (overlay_data, resources_dir, display, magpie_msg, _manual_mode) = {
            let inner = self.inner.lock().unwrap();
            let disp = Self::resolve_display(&inner);
            (
                inner.overlay_data_dir.clone(),
                inner.overlay_resources_dir.clone(),
                disp,
                inner.magpie_scaling_msg,
                inner
                    .user_settings
                    .get("manualMode")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            )
        };

        // Attach dictionaries after document readiness, outside activation.
        let init_script = overlay_main_init_script(&token, &resources_dir, None);

        let url = url::Url::parse(&format!("{base_url}index.html"))
            .map_err(|e| format!("Invalid overlay URL: {e}"))?;

        let mut builder = dictionary_host::apply_shared_webview_options(
            WebviewWindowBuilder::new(app, OVERLAY_MAIN_LABEL, WebviewUrl::External(url))
                .title("GSM Overlay")
                .transparent(true)
                .decorations(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .accept_first_mouse(true)
                .skip_taskbar(true)
                .resizable(false)
                .focusable(false)
                .shadow(false)
                .visible(false)
                .initialization_script(&init_script),
        );

        if !overlay_data.as_os_str().is_empty() {
            builder = dictionary_host::apply_profile_data_directory(builder, &overlay_data)?;
        }

        if let Some(disp) = &display {
            builder = builder
                .position(disp.bounds.x, disp.bounds.y)
                .inner_size(disp.bounds.width, disp.bounds.height);
        }

        let win = builder
            .build()
            .map_err(|e| format!("Failed creating overlay window: {e}"))?;
        self.inner.lock().unwrap().last_ignore_mouse = None;
        let host = self.clone();
        #[cfg(not(windows))]
        let win_for_focus = win.clone();
        win.on_window_event(move |event| {
            match event {
                tauri::WindowEvent::Focused(focused) => {
                    let _was_focused = std::mem::replace(
                        &mut host.inner.lock().unwrap().overlay_focused,
                        *focused,
                    );
                    #[cfg(not(windows))]
                    if _was_focused && !focused {
                        let host = host.clone();
                        let app = win_for_focus.app_handle().clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            if !host.inner.lock().unwrap().overlay_focused {
                                host.reset_interactions_for(&app, InteractionReset::FocusLost);
                            }
                        });
                    }
                    #[cfg(target_os = "macos")]
                    if *focused {
                        let webview: &tauri::Webview = win_for_focus.as_ref();
                        let _ = webview.set_focus();
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    host.inner.lock().unwrap().last_ignore_mouse = None;
                }
                _ => {}
            }
        });

        #[cfg(target_os = "linux")]
        if window_platform::is_wayland_session() {
            if let Err(error) = window_platform::apply(&win, "overlayLayer", &json!(display.as_ref().map(|d| d.id))) {
                crate::desktop_log::info(app, "overlay", format!("Using a regular overlay window: {error}"));
            }
        }
        let _ = window_platform::apply(&win, "frameless", &Value::Null);
        let _ = window_platform::apply(
            &win,
            "ignoreCursor",
            &json!({ "ignore": true, "forward": true }),
        );
        let _ = window_platform::apply(&win, "moveTop", &Value::Null);
        if magpie_msg != 0 {
            let _ = window_platform::apply(&win, "hookMessage", &json!(magpie_msg));
        }

        if let Some(disp) = &display {
            let (x, y, width, height) = Self::display_physical_bounds(disp);
            let _ = window_platform::set_physical_bounds(&win, x, y, width, height);
        }

        // Push initial display + settings immediately after build (and again on page ready)
        self.push_display_info(app);
        self.push_settings_to_main(app);
        Ok(())
    }

    async fn attach_dictionary(&self, app: &AppHandle) -> Result<(), String> {
        let _guard = self.reader_switch.lock().await;
        let dm = app.state::<DictionaryManager>();
        let (reader, ext) = dm.load_selected_extension(app).await?;
        if reader == "hachidori" {
            dm.ensure_hachidori_engine(app, &ext).await?;
        }
        let jiten = self.inner.lock().unwrap().user_settings["enableJitenReader"] == true;
        let jiten_ext = if jiten {
            Some(dm.load_jiten_extension(app).await?)
        } else {
            None
        };
        if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
            let will_reload = self
                .attach_reader_to_window_locked(app, &dm, &win, &ext, jiten_ext.as_ref())
                .await?;
            if will_reload {
                // The next document-ready handshake completes attachment.
                self.inner.lock().unwrap().dictionary_ready = false;
                return Ok(());
            }
        }
        if let Some(win) = app.get_webview_window(OVERLAY_TEXTHOOKER_LABEL) {
            if win.url().is_ok_and(|url| is_local_loopback_http_url(&url)) {
                if let Err(error) = self
                    .attach_reader_to_window_locked(app, &dm, &win, &ext, jiten_ext.as_ref())
                    .await
                {
                    crate::desktop_log::warn(
                        app,
                        "dictionary",
                        format!("TextFeed dictionary attachment warning: {error}"),
                    );
                }
            }
        }
        self.inner.lock().unwrap().dictionary_ready = true;
        self.push_settings_to_main(app);
        if jiten {
            desktop_state::emit_to_window(
                app,
                OVERLAY_MAIN_LABEL,
                "settings-updated",
                &[json!({"jitenReaderLoaded":true})],
            );
        }
        Ok(())
    }

    fn consume_settings_painted_focus(pending_settings_focus: &mut bool, visible: bool) -> bool {
        let should_focus = std::mem::replace(pending_settings_focus, false);
        should_focus || !visible
    }

    pub async fn open_settings(&self, app: &AppHandle, tab: Option<&str>) -> Result<(), String> {
        self.ensure_loaded(app);
        self.inner.lock().unwrap().pending_settings_tab = tab.map(str::to_owned);
        let base_url = self.mount_overlay_assets(app)?;

        if let Some(win) = app.get_webview_window(OVERLAY_SETTINGS_LABEL) {
            self.inner.lock().unwrap().pending_settings_focus = false;
            let _ = desktop_state::focus_window(&win);
            self.push_preload_settings(app);
            if let Some(t) = tab {
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_SETTINGS_LABEL,
                    "select-settings-tab",
                    &[json!(t)],
                );
            }
            return Ok(());
        }

        self.inner.lock().unwrap().pending_settings_focus = true;

        let token = self.register_window_access(app, OVERLAY_SETTINGS_LABEL, "overlay");
        let resources_dir = self.inner.lock().unwrap().overlay_resources_dir.clone();
        let init_script = overlay_settings_init_script(&token, &resources_dir);
        let url = url::Url::parse(&format!("{base_url}settings.html"))
            .map_err(|e| format!("Invalid settings URL: {e}"))?;

        let overlay_data = dictionary_host::overlay_data_path(app);
        let builder = dictionary_host::apply_shared_webview_options(
            WebviewWindowBuilder::new(app, OVERLAY_SETTINGS_LABEL, WebviewUrl::External(url))
                .title("GSM Overlay Settings")
                .inner_size(1200.0, 980.0)
                .prevent_overflow()
                .min_inner_size(720.0, 520.0)
                .visible(false)
                .initialization_script(&init_script),
        );
        let win = dictionary_host::apply_profile_data_directory(builder, &overlay_data)?
            .build()
            .map_err(|e| format!("Failed to create overlay settings window: {e}"))?;

        let app_clone = app.clone();
        let host_clone = self.clone();
        win.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                host_clone.unregister_window_access(&app_clone, OVERLAY_SETTINGS_LABEL);
            }
        });

        // A renderer failure must never strand an invisible native window. Normal
        // hydration uses the ready/painted handshake; this also exposes load errors.
        let fallback_host = self.clone();
        let fallback_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if !win.is_visible().unwrap_or(true) {
                fallback_host.inner.lock().unwrap().pending_settings_focus = false;
                fallback_host.push_preload_settings(&fallback_app);
                let _ = desktop_state::focus_window(&win);
            }
        });
        Ok(())
    }

    pub fn open_offset_helper(&self, app: &AppHandle, launcher_label: &str) -> Result<(), String> {
        let was_open = app.get_webview_window(OVERLAY_OFFSET_LABEL).is_some();
        self.open_simple_overlay_dialog(
            app,
            OVERLAY_OFFSET_LABEL,
            "offset-helper.html",
            "Offset Helper",
            520.0,
            640.0,
        )?;
        if !was_open {
            let launcher = app.get_webview_window(launcher_label);
            if let (Some(helper), Some(launcher)) =
                (app.get_webview_window(OVERLAY_OFFSET_LABEL), launcher)
            {
                // Move GSM out of the way so the transparent helper can show the game.
                if launcher.is_visible().unwrap_or(false) && launcher.hide().is_ok() {
                    helper.on_window_event(move |event| {
                        if matches!(event, tauri::WindowEvent::Destroyed) {
                            let _ = desktop_state::focus_window(&launcher);
                        }
                    });
                }
            }
        }
        self.push_offset_data(app);
        Ok(())
    }

    pub fn open_texthooker(&self, app: &AppHandle) -> Result<(), String> {
        self.ensure_loaded(app);
        let win = match app.get_webview_window(OVERLAY_TEXTHOOKER_LABEL) {
            Some(win) => win,
            None => self.create_texthooker(app)?,
        };
        self.activate_aux_window(app, OVERLAY_TEXTHOOKER_LABEL, &win)
            .map_err(|e| format!("Failed showing texthooker window: {e}"))?;
        Ok(())
    }

    fn create_texthooker(&self, app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
        let raw_url = {
            let inner = self.inner.lock().unwrap();
            inner
                .user_settings
                .get("texthookerUrl")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("http://127.0.0.1:{}/textfeed", inner.single_port))
        };
        let parsed =
            url::Url::parse(&raw_url).map_err(|e| format!("Invalid texthooker URL: {e}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("Texthooker URL must be http or https".into());
        }
        let local_textfeed = is_local_loopback_http_url(&parsed);
        let allowed_origin = parsed.origin().ascii_serialization();
        let init_script = if local_textfeed {
            let token = self.register_window_access(app, OVERLAY_TEXTHOOKER_LABEL, "textfeed");
            app.state::<DictionaryManager>()
                .register_portable_host_origin(app, &allowed_origin);
            overlay_textfeed_init_script(&token, &allowed_origin)
        } else {
            AUX_WINDOW_SCRIPT.to_owned()
        };
        let nav_origin = allowed_origin.clone();
        let mut builder = dictionary_host::apply_shared_webview_options(WebviewWindowBuilder::new(
            app,
            OVERLAY_TEXTHOOKER_LABEL,
            WebviewUrl::External(parsed),
        ))
        .title("GSM Texthooker")
        .window_classname(OVERLAY_TEXTHOOKER_LABEL)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .accept_first_mouse(true)
        .skip_taskbar(true)
        .inner_size(1100.0, 760.0)
        .visible(false)
        .initialization_script(&init_script)
        .on_navigation(move |url| {
            if local_textfeed {
                url.origin().ascii_serialization() == nav_origin
            } else {
                matches!(url.scheme(), "http" | "https")
            }
        })
        .on_new_window(|target, _| {
            if matches!(target.scheme(), "http" | "https") {
                let _ = crate::native::shell_open_external(target.as_str());
            }
            tauri::webview::NewWindowResponse::Deny
        });
        if local_textfeed {
            let loaded_host = self.clone();
            let loaded_app = app.clone();
            builder = builder.on_page_load(move |_, event| {
                if event.event() != tauri::webview::PageLoadEvent::Finished {
                    return;
                }
                loaded_app
                    .state::<DictionaryManager>()
                    .clear_window_content_contexts(OVERLAY_TEXTHOOKER_LABEL);
                let host = loaded_host.clone();
                let app_handle = loaded_app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = host.attach_dictionary_to_texthooker(&app_handle).await {
                        crate::desktop_log::warn(
                            &app_handle,
                            "dictionary",
                            format!("TextFeed dictionary attachment failed: {error}"),
                        );
                    }
                });
            });
        }
        let directory = self.inner.lock().unwrap().overlay_data_dir.clone();
        let win = match dictionary_host::apply_profile_data_directory(builder, &directory)
            .and_then(|b| b.build().map_err(|e| format!("Failed opening texthooker window: {e}")))
        {
            Ok(win) => win,
            Err(error) => {
                if local_textfeed {
                    self.unregister_window_access(app, OVERLAY_TEXTHOOKER_LABEL);
                }
                return Err(error);
            }
        };
        self.install_aux_window(app, &win);
        Ok(win)
    }

    fn install_aux_window(&self, app: &AppHandle, window: &tauri::WebviewWindow) {
        let _ = window_platform::apply(window, "opacity", &json!(0.95));
        let host = self.clone();
        let app = app.clone();
        let label = window.label().to_owned();
        #[cfg(target_os = "macos")]
        let win_for_focus = window.clone();
        window.on_window_event(move |event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                host.hide_aux_window(&app, &label);
            }
            tauri::WindowEvent::Destroyed => {
                host.unregister_window_access(&app, &label);
                if label == OVERLAY_TEXTHOOKER_LABEL {
                    app.state::<DictionaryManager>()
                        .clear_window_content_contexts(&label);
                    host.set_process_pause("texthooker_hotkey", false);
                }
                let was_active = {
                    let mut inner = host.inner.lock().unwrap();
                    if inner.active_aux_window.as_deref() == Some(label.as_str()) {
                        inner.active_aux_window = None;
                        true
                    } else {
                        false
                    }
                };
                if was_active {
                    host.sync_game_visibility(&app);
                }
            }
            #[cfg(target_os = "macos")]
            tauri::WindowEvent::Focused(true) => {
                let webview: &tauri::Webview = win_for_focus.as_ref();
                let _ = webview.set_focus();
            }
            _ => {}
        });
    }

    fn persist_custom_page_url(&self, window: &tauri::WebviewWindow) {
        if let Ok(url) = window.url() {
            if matches!(url.scheme(), "http" | "https") {
                let mut inner = self.inner.lock().unwrap();
                let configured = inner.user_settings["customPageUrl"]
                    .as_str()
                    .and_then(normalize_custom_page_url);
                if let Some(configured) = configured {
                    inner
                        .custom_page_saved_urls
                        .insert(configured.clone(), url.to_string());
                    let saved = inner
                        .user_settings
                        .entry("customPageLastUrls")
                        .or_insert_with(|| json!({}));
                    if !saved.is_object() {
                        *saved = json!({});
                    }
                    saved[configured] = json!(url.as_str());
                    Self::persist_user_settings_locked(&inner);
                }
            }
        }
    }

    fn deactivate_other_aux_window(&self, app: &AppHandle, next_label: &str) {
        let other = match next_label {
            OVERLAY_TEXTHOOKER_LABEL => OVERLAY_CUSTOM_PAGE_LABEL,
            OVERLAY_CUSTOM_PAGE_LABEL => OVERLAY_TEXTHOOKER_LABEL,
            _ => return,
        };
        if let Some(window) = app.get_webview_window(other) {
            if other == OVERLAY_CUSTOM_PAGE_LABEL {
                self.persist_custom_page_url(&window);
            }
            if window.is_visible().unwrap_or(false) {
                let _ = window.hide();
                if other == OVERLAY_TEXTHOOKER_LABEL {
                    crate::memory::sync_visibility(&window);
                }
            }
        }
        if other == OVERLAY_TEXTHOOKER_LABEL {
            self.set_process_pause("texthooker_hotkey", false);
        }
    }

    fn activate_aux_window(
        &self,
        app: &AppHandle,
        label: &str,
        win: &tauri::WebviewWindow,
    ) -> Result<(), String> {
        let previous = {
            let mut inner = self.inner.lock().unwrap();
            inner.active_aux_window.replace(label.to_owned())
        };
        self.deactivate_other_aux_window(app, label);
        // Windows may have moved the hidden window even if the original
        // monitor layout was restored between two display polls.
        self.position_overlay_window(win);
        // Hide the game overlay, VN Guide HUD, and pointer forwarding before
        // revealing the companion page so overlay lookups cannot bleed over it.
        self.sync_game_visibility(app);
        let _ = win.set_always_on_top(true);
        if let Err(error) = desktop_state::focus_window(win) {
            let previous = previous.filter(|prev| {
                prev != label
                    && app
                        .get_webview_window(prev)
                        .is_some_and(|w| w.is_visible().unwrap_or(false))
            });
            let mut inner = self.inner.lock().unwrap();
            if inner.active_aux_window.as_deref() == Some(label) {
                inner.active_aux_window = previous;
            }
            drop(inner);
            self.sync_game_visibility(app);
            return Err(error);
        }
        if label == OVERLAY_TEXTHOOKER_LABEL {
            self.set_process_pause("texthooker_hotkey", true);
        }
        Ok(())
    }

    pub fn hide_aux_window(&self, app: &AppHandle, label: &str) {
        if !matches!(label, OVERLAY_CUSTOM_PAGE_LABEL | OVERLAY_TEXTHOOKER_LABEL) {
            return;
        }
        let mut was_visible = false;
        if let Some(window) = app.get_webview_window(label) {
            was_visible = window.is_visible().unwrap_or(false);
            if label == OVERLAY_CUSTOM_PAGE_LABEL {
                self.persist_custom_page_url(&window);
            }
            let _ = window.hide();
            if label == OVERLAY_TEXTHOOKER_LABEL {
                crate::memory::sync_visibility(&window);
            }
        }
        let was_active = {
            let mut inner = self.inner.lock().unwrap();
            if inner.active_aux_window.as_deref() == Some(label) {
                inner.active_aux_window = None;
                true
            } else {
                false
            }
        };
        if label == OVERLAY_TEXTHOOKER_LABEL {
            self.set_process_pause("texthooker_hotkey", false);
        }
        if was_active || was_visible {
            self.restore_game_focus(app);
            self.sync_game_visibility(app);
        }
    }

    fn open_simple_overlay_dialog(
        &self,
        app: &AppHandle,
        label: &str,
        html_file: &str,
        title: &str,
        width: f64,
        height: f64,
    ) -> Result<(), String> {
        self.ensure_loaded(app);
        let base_url = self.mount_overlay_assets(app)?;
        if let Some(win) = app.get_webview_window(label) {
            let _ = desktop_state::focus_window(&win);
            return Ok(());
        }
        let token = self.register_window_access(app, label, "overlay");
        let init_script = overlay_simple_ipc_init_script(&token);
        let url = url::Url::parse(&format!("{base_url}{html_file}"))
            .map_err(|e| format!("Invalid dialog URL: {e}"))?;
        let loaded_host = self.clone();
        let loaded_app = app.clone();
        let loaded_label = label.to_owned();
        let overlay_data = dictionary_host::overlay_data_path(app);
        let offset_helper = label == OVERLAY_OFFSET_LABEL;
        let mut builder = dictionary_host::apply_shared_webview_options(
            WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
                .title(title)
                .inner_size(width, height)
                .always_on_top(true)
                .visible(!offset_helper)
                .initialization_script(&init_script)
                .on_page_load(move |_, event| {
                    if event.event() != tauri::webview::PageLoadEvent::Finished {
                        return;
                    }
                    let payload = {
                        let inner = loaded_host.inner.lock().unwrap();
                        json!({"game":inner.game_state.game,"initial":inner.user_settings,
                            "runtimeState":{"backend":inner.manual_hotkey_backend,
                                "backendReason":inner.manual_hotkey_backend_reason,
                                "assignedHotkey":inner.assigned_manual_hotkey,
                                "keyboardAvailable":inner.keyboard_available,
                                "keyboardError":inner.keyboard_error}})
                    };
                    let channel = match loaded_label.as_str() {
                        OVERLAY_REC_MANUAL_LABEL => "preload-manual-mode-recommendation",
                        OVERLAY_REC_FS_LABEL => "preload-fullscreen-mode-recommendation",
                        _ => return,
                    };
                    desktop_state::emit_to_window(&loaded_app, &loaded_label, channel, &[payload]);
                }),
        );
        let display = if offset_helper {
            let displays = collect_displays(app);
            let mut inner = self.inner.lock().unwrap();
            if !displays.is_empty() {
                inner.displays = displays;
            }
            Self::resolve_display(&inner)
        } else {
            None
        };
        if offset_helper {
            builder = builder
                .transparent(true)
                .background_color(tauri::webview::Color(0, 0, 0, 0))
                .decorations(false)
                .shadow(false);
            if let Some(display) = &display {
                builder = builder
                    .position(display.bounds.x, display.bounds.y)
                    .inner_size(display.bounds.width, display.bounds.height);
            }
        }
        let win = dictionary_host::apply_profile_data_directory(builder, &overlay_data)?
            .build()
            .map_err(|e| format!("Failed creating {label}: {e}"))?;

        if offset_helper {
            // Wayland ignores requested top-level window positions. Fullscreen
            // requests carry the target monitor through to the compositor.
            if window_platform::is_wayland_session() || display.is_none() {
                let fullscreen = display.as_ref().map_or_else(
                    || win.set_fullscreen(true),
                    |display| {
                        win.set_fullscreen_on_monitor(PhysicalPosition::new(
                            display.physical_bounds.x + display.physical_bounds.width / 2.0,
                            display.physical_bounds.y + display.physical_bounds.height / 2.0,
                        ))
                    },
                );
                if fullscreen.is_err() {
                    let _ = win.maximize();
                }
            } else if let Some(display) = &display {
                let (x, y, width, height) = Self::display_physical_bounds(display);
                let _ = window_platform::set_physical_bounds(&win, x, y, width, height);
            }
            desktop_state::focus_window(&win)?;
        } else if std::env::var_os("GSM_SMOKE_TEST").is_none() {
            let _ = desktop_state::focus_window(&win);
        }

        let app_clone = app.clone();
        let host_clone = self.clone();
        let label_owned = label.to_string();
        win.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                host_clone.unregister_window_access(&app_clone, &label_owned);
            }
        });
        Ok(())
    }

    fn push_display_info(&self, app: &AppHandle) {
        let disp = {
            let inner = self.inner.lock().unwrap();
            Self::resolve_display(&inner)
        };
        if let Some(d) = disp {
            if let Ok(v) = serde_json::to_value(&d) {
                desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "display-info", &[v]);
            }
        }
    }

    fn push_settings_to_main(&self, app: &AppHandle) {
        let mut settings = {
            let inner = self.inner.lock().unwrap();
            let mut settings = inner.user_settings.clone();
            settings.insert("manualMode".into(), json!(Self::manual_mode(&inner)));
            settings.insert("linuxInputRegionsEnabled".into(), json!(Self::linux_uses_regions(&inner)));
            settings.insert(
                "vnGuideChoiceClickThroughActive".into(),
                json!(inner.vn_guide_choice_click_through),
            );
            settings
        };
        settings.insert(
            "gamepadServerPort".into(),
            json!(resolve_gamepad_port(&settings, Some(app))),
        );
        let reader = settings
            .get("dictionaryReaderSelection")
            .cloned()
            .unwrap_or(json!("yomitan"));
        settings.insert("dictionaryReader".into(), reader);
        desktop_state::emit_to_window(
            app,
            OVERLAY_MAIN_LABEL,
            "load-settings",
            &[Value::Object(settings)],
        );
    }

    async fn handle_vn_guide_drag(&self, app: &AppHandle, action: &str, value: Option<&Value>) -> Value {
        let dx = value
            .and_then(|v| v.get("dx"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .unwrap_or(0.0);
        let dy = value
            .and_then(|v| v.get("dy"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .unwrap_or(0.0);

        let origin = {
            let existing = self.inner.lock().unwrap().vn_guide_drag_origin;
            if let Some(origin) = existing {
                Some(origin)
            } else {
                let snap = self
                    .vn_guide
                    .lock()
                    .await
                    .as_ref()
                    .map(VnGuideController::snapshot);
                if let Some(snap) = snap {
                    let mut inner = self.inner.lock().unwrap();
                    let disp = Self::resolve_display(&inner);
                    let (area_x, area_y, area_w, area_h, scale_factor) =
                        resolve_vn_guide_target_area(
                            &inner.displays,
                            disp.as_ref(),
                            inner.last_window_state.as_ref(),
                            inner.magpie_info.as_ref(),
                            &snap,
                        );
                    let (px, py, pw, ph, _, hud_scale) = resolve_vn_guide_physical_placement(
                        &inner.displays,
                        disp.as_ref(),
                        inner.last_window_state.as_ref(),
                        inner.magpie_info.as_ref(),
                        &snap,
                    );
                    let (start_x, start_y) = app
                        .get_webview_window(OVERLAY_VN_GUIDE_LABEL)
                        .and_then(|w| w.outer_position().ok())
                        .map(|p| (p.x, p.y))
                        .unwrap_or((px, py));
                    let next = VnGuideDragOrigin {
                        start_x,
                        start_y,
                        area_x,
                        area_y,
                        area_w,
                        area_h,
                        phys_w: pw,
                        phys_h: ph,
                        scale_factor,
                        hud_scale,
                    };
                    inner.vn_guide_drag_origin = Some(next);
                    Some(next)
                } else {
                    None
                }
            }
        };

        let Some(origin) = origin else {
            return Value::Null;
        };
        let margin_px = 18.0 * origin.hud_scale * origin.scale_factor;
        let min_x = origin.area_x + margin_px;
        let max_x = (origin.area_x + origin.area_w - origin.phys_w as f64 - margin_px).max(min_x);
        let min_y = origin.area_y + margin_px;
        let max_y = (origin.area_y + origin.area_h - origin.phys_h as f64 - margin_px).max(min_y);
        let nx = (origin.start_x as f64 + dx * origin.scale_factor)
            .clamp(min_x, max_x)
            .round() as i32;
        let ny = (origin.start_y as f64 + dy * origin.scale_factor)
            .clamp(min_y, max_y)
            .round() as i32;

        if let Some(win) = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL) {
            let _ = win.set_position(tauri::Position::Physical(PhysicalPosition::new(nx, ny)));
        }

        if action == "drag-end" {
            self.inner.lock().unwrap().vn_guide_drag_origin = None;
            let (custom_x, custom_y) = normalize_vn_guide_custom_anchor(
                origin.area_x,
                origin.area_y,
                origin.area_w,
                origin.area_h,
                origin.phys_w as f64,
                origin.phys_h as f64,
                margin_px,
                nx as f64,
                ny as f64,
            );
            let mut patch = Map::new();
            patch.insert("vnGuideAnchor".into(), json!("custom"));
            patch.insert("vnGuideCustomX".into(), json!(custom_x));
            patch.insert("vnGuideCustomY".into(), json!(custom_y));
            self.apply_setting_updates(app, patch, false);
            return json!({ "anchor": "custom", "customX": custom_x, "customY": custom_y });
        }

        json!({ "x": nx, "y": ny })
    }

    fn push_preload_settings(&self, app: &AppHandle) {
        if app.get_webview_window(OVERLAY_SETTINGS_LABEL).is_none() {
            return;
        }
        let (preload, displays) = {
            let inner = self.inner.lock().unwrap();
            let mut user_settings = inner.user_settings.clone();
            user_settings.insert(
                "gamepadServerPort".into(),
                json!(resolve_gamepad_port(&user_settings, Some(app))),
            );
            let preload = json!({
                "userSettings": Value::Object(user_settings),
                "websocketStates": {
                    "ws1": if inner.ws1_connected { "connected" } else { "disconnected" },
                    "ws2": if inner.ws2_connected { "connected" } else { "disconnected" }
                },
                "defaultSettings": Value::Object(default_user_settings_map()),
                "runtimeSettings": {
                    "coverageHistory": inner.coverage_history,
                    "waylandShortcutPortal": window_platform::uses_wayland_shortcut_portal(),
                    "manualHotkeyBackend": inner.manual_hotkey_backend,
                    "manualHotkeyBackendReason": inner.manual_hotkey_backend_reason,
                    "manualHotkeyKeyboardAvailable": inner.keyboard_available,
                    "manualHotkeyKeyboardError": inner.keyboard_error,
                    "manualHotkeyAssigned": inner.assigned_manual_hotkey,
                },
                "profileState": overlay_profile_state(&inner.user_settings, &inner.profile_state),
            });
            (preload, inner.displays.clone())
        };
        let labels: Vec<_> = displays.iter().map(DisplayInfo::settings_label).collect();
        desktop_state::emit_to_window(
            app,
            OVERLAY_SETTINGS_LABEL,
            "gsm-overlay-monitors",
            &[json!(labels)],
        );
        desktop_state::emit_to_window(
            app,
            OVERLAY_SETTINGS_LABEL,
            "preload-settings",
            &[preload],
        );
        let pending_tab = self.inner.lock().unwrap().pending_settings_tab.take();
        if let Some(tab) = pending_tab {
            desktop_state::emit_to_window(
                app,
                OVERLAY_SETTINGS_LABEL,
                "select-settings-tab",
                &[json!(tab)],
            );
        }
    }

    fn broadcast_settings_update(&self, app: &AppHandle, patch: &Map<String, Value>) {
        self.refresh_tray(app);
        let mut patch = patch.clone();
        if patch.contains_key("manualMode") || patch.contains_key("platformOverride")
            || patch.contains_key("manualModeType")
        {
            let inner = self.inner.lock().unwrap();
            patch.insert("manualMode".into(), json!(Self::manual_mode(&inner)));
            patch.insert("linuxInputRegionsEnabled".into(), json!(Self::linux_uses_regions(&inner)));
        }
        if let Some(port) = input_server::port(app) {
            patch.insert("gamepadServerPort".into(), json!(port));
        }
        let val = Value::Object(patch);
        for label in [
            OVERLAY_MAIN_LABEL,
            OVERLAY_SETTINGS_LABEL,
            OVERLAY_REC_MANUAL_LABEL,
            OVERLAY_REC_FS_LABEL,
        ] {
            if app.get_webview_window(label).is_some() {
                desktop_state::emit_to_window(
                    app,
                    label,
                    "settings-updated",
                    std::slice::from_ref(&val),
                );
            }
        }
    }

    fn persist_user_settings_locked(inner: &OverlayInner) {
        if inner.overlay_data_dir.as_os_str().is_empty() {
            return;
        }
        let mut settings = inner.user_settings.clone();
        settings.insert(
            "pendingGsmOverlayConfig".into(),
            Value::Object(inner.pending_config.clone()),
        );
        let dir = inner.overlay_data_dir.clone();
        #[cfg(test)]
        {
            if let Err(error) = save_settings_atomic(&dir, &settings) {
                crate::desktop_log::stderr_only(
                    "overlay",
                    "WARNING",
                    format!("Could not save overlay settings: {error}"),
                );
            }
        }
        #[cfg(not(test))]
        {
            use std::sync::OnceLock;
            static WRITER: OnceLock<std::sync::mpsc::Sender<(PathBuf, Map<String, Value>)>> =
                OnceLock::new();
            let tx = WRITER.get_or_init(|| {
                let (tx, rx) = std::sync::mpsc::channel::<(PathBuf, Map<String, Value>)>();
                let _ = std::thread::Builder::new()
                    .name("overlay-settings-writer".into())
                    .spawn(move || {
                        while let Ok(first) = rx.recv() {
                            // Coalesce rapid back-to-back updates per data directory while preserving order.
                            let mut pending: Vec<(PathBuf, Map<String, Value>)> = vec![first];
                            while let Ok(next) = rx.try_recv() {
                                if let Some(slot) = pending.iter_mut().find(|(d, _)| *d == next.0) {
                                    slot.1 = next.1;
                                } else {
                                    pending.push(next);
                                }
                            }
                            for (dir, snapshot) in pending {
                                if let Err(error) = save_settings_atomic(&dir, &snapshot) {
                                    crate::desktop_log::stderr_only(
                                        "overlay",
                                        "WARNING",
                                        format!("Could not save overlay settings: {error}"),
                                    );
                                }
                            }
                        }
                    });
                tx
            });
            let _ = tx.send((dir, settings));
        }
    }

    pub(crate) fn apply_setting_updates(
        &self,
        app: &AppHandle,
        updates: Map<String, Value>,
        from_gsm_backend: bool,
    ) {
        let mut gsm_sync_patch = Map::new();
        self.ensure_loaded(app);
        // Dispose auxiliary pages before replacing their configured URL so the
        // old navigation is saved under the old page, never under the new one.
        for (label, key, disable_key) in [
            (
                OVERLAY_CUSTOM_PAGE_LABEL,
                "customPageUrl",
                Some("customPageEnabled"),
            ),
            (OVERLAY_TEXTHOOKER_LABEL, "texthookerUrl", None),
        ] {
            let dispose = {
                let inner = self.inner.lock().unwrap();
                updates
                    .get(key)
                    .is_some_and(|value| inner.user_settings.get(key) != Some(value))
                    || disable_key.is_some_and(|key| updates.get(key) == Some(&json!(false)))
            };
            if dispose {
                if let Some(window) = app.get_webview_window(label) {
                    self.hide_aux_window(app, label);
                    let _ = window.destroy();
                }
            }
        }
        let previous_reader = self.inner.lock().unwrap().user_settings["dictionaryReaderSelection"]
            .as_str()
            .unwrap_or("yomitan")
            .to_owned();
        let jiten_was_enabled =
            self.inner.lock().unwrap().user_settings["enableJitenReader"] == true;
        let explicit_monitor_bounds = updates.contains_key("monitor_to_capture_bounds");
        let explicit_monitor_id = updates.contains_key("monitor_to_capture_id");
        let refreshed_displays = updates
            .keys()
            .any(|key| {
                matches!(
                    key.as_str(),
                    "monitor_to_capture" | "monitor_to_capture_id" | "monitor_to_capture_bounds"
                )
            })
            .then(|| collect_displays(app));
        let mut activation_changed = false;
        let mut hotkey_changed = false;
        let mut monitor_changed = false;
        let mut vn_guide_changed = false;
        let mut pomodoro_changed = false;
        let mut applied = Map::new();

        {
            let mut inner = self.inner.lock().unwrap();
            let was_manual = Self::manual_mode(&inner);
            let used_regions = Self::linux_uses_regions(&inner);
            let single_port = inner.single_port;
            let enabling_profiles = updates.get(OVERLAY_SETTINGS_PROFILES_ENABLED_KEY)
                == Some(&json!(true))
                && inner
                    .user_settings
                    .get(OVERLAY_SETTINGS_PROFILES_ENABLED_KEY)
                    != Some(&json!(true));
            let mut updates = updates;
            if enabling_profiles {
                let mut restored = inner.user_settings.clone();
                restore_active_profile(&mut restored);
                updates.extend(build_profile_snapshot(&restored));
            }
            for (k, v) in updates {
                if window_platform::uses_wayland_shortcut_portal()
                    && (k == "showHotkey" || GLOBAL_HOTKEY_KEYS.iter().any(|(key, _)| *key == k))
                    && v.as_str().is_some_and(is_modifier_only_hotkey)
                {
                    if let Some(previous) = inner.user_settings.get(&k) {
                        applied.insert(k, previous.clone());
                    }
                    continue;
                }
                if !from_gsm_backend {
                    if let Some(gsm_field) = overlay_key_to_gsm_field(&k) {
                        gsm_sync_patch.insert(gsm_field.to_string(), v.clone());
                    }
                }
                #[cfg(windows)]
                if k == "windowCoverageExclusions" {
                    if let Some(obs) = app.try_state::<crate::obs::Obs>() {
                        obs.set_window_coverage_exclusions(v.as_str().unwrap_or_default());
                    }
                }
                if k == "pinned" {
                    inner.pinned = v.as_bool().unwrap_or(false);
                }
                if matches!(
                    k.as_str(),
                    "monitor_to_capture" | "monitor_to_capture_id" | "monitor_to_capture_bounds"
                ) {
                    monitor_changed = true;
                }
                if inner.user_settings.get(&k) != Some(&v) && (k.contains("Hotkey")
                    || k == "showHotkey"
                    || k == "manualMode"
                    || k == "manualModeType"
                    || k == "routeAllHotkeysThroughInputServer"
                    || matches!(
                        k.as_str(),
                        "gamepadEnabled"
                            | "gamepadKeyboardEnabled"
                            | "gamepadDeviceBlacklist"
                            | "vnGuideEnabled"
                            | "customPageEnabled"
                            | "platformOverride"
                    ))
                {
                    hotkey_changed = true;
                }
                if k.starts_with("vnGuide") {
                    vn_guide_changed = true;
                }
                if k.starts_with("pomodoro") {
                    pomodoro_changed = true;
                }
                inner.user_settings.insert(k.clone(), v.clone());
                applied.insert(k, v);
            }

            if was_manual != Self::manual_mode(&inner) || used_regions != Self::linux_uses_regions(&inner) {
                activation_changed = true;
                inner.linux_input_regions.clear();
                inner.linux_game_focused = None;
                if Self::capture_available(&inner) && !Self::manual_mode(&inner) {
                    inner.startup_hidden = false;
                }
            }

            if normalize_user_settings(&mut inner.user_settings, single_port) {
                for key in [
                    "weburl1",
                    "weburl2",
                    "texthookerUrl",
                    "localVocabularyEnabled",
                ] {
                    if let Some(val) = inner.user_settings.get(key) {
                        applied.insert(key.into(), val.clone());
                    }
                }
                if let Some(value) = applied.get_mut("requireGameFocusForPushToShow") {
                    *value = inner.user_settings["requireGameFocusForPushToShow"].clone();
                }
            }

            if hotkey_changed {
                let cleared = resolve_hotkey_conflicts(&mut inner.user_settings);
                for key in cleared {
                    applied.insert(key, json!(""));
                }
            }

            if monitor_changed {
                if let Some(displays) = refreshed_displays {
                    inner.displays = displays;
                }
                if !explicit_monitor_bounds && !inner.displays.is_empty() {
                    let resolved = if explicit_monitor_id {
                        let id = inner
                            .user_settings
                            .get("monitor_to_capture_id")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let idx = inner
                            .user_settings
                            .get("monitor_to_capture")
                            .and_then(|v| {
                                v.as_i64()
                                    .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
                            })
                            .unwrap_or(0);
                        select_target_display(&inner.displays, idx, id)
                    } else {
                        inner
                            .user_settings
                            .get("monitor_to_capture")
                            .and_then(|v| {
                                v.as_u64()
                                    .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
                            })
                            .and_then(|idx| inner.displays.get(idx as usize).cloned())
                    };
                    if let Some(display) = resolved {
                        inner
                            .user_settings
                            .insert("monitor_to_capture".into(), json!(display.id));
                        inner.user_settings.insert(
                            "monitor_to_capture_id".into(),
                            json!(Self::display_bounds_monitor_id(&display)),
                        );
                        inner.user_settings.insert(
                            "monitor_to_capture_bounds".into(),
                            Self::display_physical_bounds_json(&display),
                        );
                    }
                }
                let idx = inner
                    .user_settings
                    .get("monitor_to_capture")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                inner.selected_display_index = if idx < inner.displays.len() { idx } else { 0 };
            }

            if pomodoro_changed {
                let enabled = inner
                    .user_settings
                    .get("pomodoroEnabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let work_mins = inner
                    .user_settings
                    .get("pomodoroWorkMinutes")
                    .and_then(Value::as_i64)
                    .unwrap_or(25)
                    .clamp(1, 180);
                inner.pomodoro.enabled = enabled;
                inner.pomodoro.last_tick = None;
                if !enabled {
                    inner.pomodoro.active = false;
                }
                inner.pomodoro.mode = "work".into();
                inner.pomodoro.remaining_secs = work_mins * 60;
            }

            if inner
                .user_settings
                .get(OVERLAY_SETTINGS_PROFILES_ENABLED_KEY)
                == Some(&json!(true))
            {
                let active = inner
                    .user_settings
                    .get(OVERLAY_ACTIVE_PROFILE_KEY)
                    .and_then(Value::as_str)
                    .unwrap_or(DEFAULT_GSM_PROFILE_NAME)
                    .to_owned();
                let snapshot = build_profile_snapshot(&inner.user_settings);
                inner
                    .user_settings
                    .entry(OVERLAY_PROFILE_SETTINGS_KEY)
                    .or_insert_with(|| json!({}))[active] = Value::Object(snapshot);
            }

            if applied
                .keys()
                .any(|key| VN_GUIDE_SCENE_SETTING_KEYS.contains(&key.as_str()))
            {
                let scene = inner.vn_guide_scene.clone();
                record_guide_scene(&mut inner.user_settings, scene.as_deref());
            }
            Self::persist_user_settings_locked(&inner);

            if !gsm_sync_patch.is_empty() {
                inner.pending_config.extend(gsm_sync_patch.clone());
                Self::persist_user_settings_locked(&inner);
                if let Some(tx) = &inner.ws2_tx {
                    let _ = tx.send(Ws2Outbound::CoalescedConfig(json!({
                        "type": "set-gsm-overlay-config",
                        "settings": Value::Object(gsm_sync_patch),
                    })));
                }
            }
        }

        if monitor_changed {
            self.reposition_main_overlay(app);
            self.push_display_info(app);
        }
        if hotkey_changed {
            self.sync_all_hotkeys(app);
            let active = self.inner.lock().unwrap().manual_hotkey.reset();
            if active {
                self.emit_manual_hotkey_state(app, false);
            }
        }
        if pomodoro_changed {
            self.emit_pomodoro_state(app);
        }
        if activation_changed {
            self.reset_interactions(app);
            self.sync_game_visibility(app);
        }
        if !applied.is_empty() {
            self.broadcast_settings_update(app, &applied);
        }
        if applied.contains_key("textHoverClickThrough")
            || applied.contains_key("manualMode")
            || applied.contains_key("pinned")
        {
            self.inner.lock().unwrap().text_hover_ignoring = Some(true);
            self.sync_window_ignore_mouse(app);
            desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "text-hover-refresh", &[]);
        }
        if applied
            .get("dictionaryReaderSelection")
            .and_then(Value::as_str)
            .is_some_and(|next| next != previous_reader)
        {
            let host = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = host.refresh_dictionary(&app, previous_reader).await {
                    crate::desktop_log::warn(
                        &app,
                        "overlay",
                        format!("Dictionary switch: {error}"),
                    );
                }
            });
        }
        if !jiten_was_enabled && applied.get("enableJitenReader") == Some(&json!(true)) {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                match app
                    .state::<DictionaryManager>()
                    .load_jiten_extension(&app)
                    .await
                {
                    Ok(_) => {
                        if let Some(window) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                            if let Ok(url) = window.url() {
                                let _ = window.navigate(url);
                            }
                        }
                    }
                    Err(error) => desktop_state::emit_to_window(
                        &app,
                        OVERLAY_SETTINGS_LABEL,
                        "dictionary-reader-error",
                        &[json!(error)],
                    ),
                }
            });
        } else if jiten_was_enabled && applied.get("enableJitenReader") == Some(&json!(false)) {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = app
                    .state::<DictionaryManager>()
                    .disable_jiten_extension(&app)
                    .await
                {
                    crate::desktop_log::warn(
                        &app,
                        "overlay",
                        format!("Disable Jiten Reader: {error}"),
                    );
                }
            });
        }
        if applied.contains_key(OVERLAY_SETTINGS_PROFILES_ENABLED_KEY) {
            self.push_preload_settings(app);
        }
        if applied.contains_key("magpieCompatibility") {
            self.refresh_magpie_state(app);
        }
        if applied.contains_key("hideCoveredText") {
            self.sync_vn_guide_bounds(app);
        }
        if vn_guide_changed {
            let app_c = app.clone();
            let this_c = self.clone();
            tauri::async_runtime::spawn(async move {
                this_c.reconfigure_vn_guide(&app_c, false).await;
            });
        }
    }

    fn reposition_main_overlay(&self, app: &AppHandle) {
        for label in [
            OVERLAY_MAIN_LABEL,
            OVERLAY_TEXTHOOKER_LABEL,
            OVERLAY_CUSTOM_PAGE_LABEL,
            #[cfg(windows)]
            OVERLAY_OFFSET_LABEL,
        ] {
            if let Some(window) = app.get_webview_window(label) {
                self.position_overlay_window(&window);
            }
        }
        #[cfg(windows)]
        self.push_offset_data(app);
        self.sync_vn_guide_bounds(app);
    }

    fn position_overlay_window(&self, win: &tauri::WebviewWindow) {
        let disp = if win.label() == OVERLAY_TEXTHOOKER_LABEL {
            let app = win.app_handle();
            let displays = collect_displays(app);
            let session = app.state::<crate::obs::Obs>().game_session();
            Self::texthooker_display(
                &self.inner.lock().unwrap(),
                &displays,
                &session["window_state"]["overlay_monitor_bounds"],
            )
        } else {
            Self::resolve_display(&self.inner.lock().unwrap())
        };
        if let Some(d) = disp {
            #[cfg(target_os = "linux")]
            if win.label() == OVERLAY_MAIN_LABEL && window_platform::is_wayland_session()
                && window_platform::apply(win, "overlayLayer", &json!(d.id)).is_ok()
            {
                return;
            }
            let (x, y, width, height) = Self::display_physical_bounds(&d);
            let _ = window_platform::set_physical_bounds(win, x, y, width, height);
        }
    }

    fn reconcile_main_overlay_bounds(&self, app: &AppHandle) -> bool {
        let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) else {
            return false;
        };
        #[cfg(target_os = "linux")]
        if window_platform::is_wayland_session() {
            return false;
        }
        let (mut target, needs_refresh) = {
            let inner = self.inner.lock().unwrap();
            let resolved = Self::resolve_display(&inner);
            let refresh = resolved.is_none()
                || (Self::has_live_session_monitor(&inner)
                    && Self::live_session_display(&inner, &inner.displays).is_none());
            (resolved, refresh)
        };
        if needs_refresh {
            let fresh = collect_displays(app);
            let mut inner = self.inner.lock().unwrap();
            if !fresh.is_empty() {
                inner.displays = fresh;
            }
            target = Self::resolve_display(&inner);
        }
        let Some(display) = target else {
            return false;
        };
        let expected = Self::display_physical_bounds(&display);
        let Some(actual) = window_platform::window_physical_bounds(&win) else {
            return false;
        };
        if actual == expected {
            return false;
        }
        let _ = window_platform::set_physical_bounds(
            &win, expected.0, expected.1, expected.2, expected.3,
        );
        self.push_display_info(app);
        true
    }

    fn emit_pomodoro_state(&self, app: &AppHandle) {
        let payload = {
            let inner = self.inner.lock().unwrap();
            json!({
                "enabled": inner.pomodoro.enabled,
                "phase": inner.pomodoro.mode,
                "running": inner.pomodoro.active,
                "remainingMs": inner.pomodoro.remaining_secs * 1000,
                "endTimestamp": if inner.pomodoro.active { Some(now_ms() + inner.pomodoro.remaining_secs.max(0) as u64 * 1000) } else { None },
            })
        };
        desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "pomodoro-update", &[payload]);
    }

    fn sync_window_ignore_mouse(&self, app: &AppHandle) {
        let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) else {
            return;
        };
        let next = {
            let mut inner = self.inner.lock().unwrap();
            let (ignore, focusable) = if inner.running {
                Self::mouse_policy(&inner)
            } else {
                (true, false)
            };
            // Continue tracking across dictionary frames and transparent pixels,
            // even while a control owns clicks. Magpie has its own pointer feed.
            let forward = inner.running
                && Self::capture_available(&inner)
                && !inner.is_afk
                && inner.magpie_info.is_none();
            let clickthrough = forward && Self::clickthrough_polling_enabled(&inner);
            let regions = (Self::linux_uses_regions(&inner) && !ignore
                && (!inner.yomitan_showing || Self::toggle_mouse_routing(&inner))
                && !inner.navigation_active && !inner.resize_mode)
                .then(|| inner.linux_input_regions.clone());
            let next = AppliedIgnoreMouseState {
                ignore,
                focusable,
                forward,
                clickthrough,
                lookup_polling: (clickthrough && inner.lookup_polling)
                    || (forward && Self::toggle_mouse_routing(&inner)),
                regions,
            };
            if inner.last_ignore_mouse.as_ref() == Some(&next) {
                return;
            }
            inner.last_ignore_mouse = Some(next.clone());
            next
        };
        let _ = win.set_focusable(next.focusable);
        let _ = window_platform::apply(
            &win,
            "ignoreCursor",
            &json!({ "ignore": next.ignore, "forward": next.forward, "lookupPolling": next.lookup_polling,
                "pollAfterText": next.clickthrough, "inputRegions": next.regions }),
        );
    }

    fn sync_game_visibility(&self, app: &AppHandle) {
        self.apply_game_visibility(app, false);
    }

    fn apply_game_visibility(&self, app: &AppHandle, input_already_reset: bool) {
        let (available, afk, hidden) = {
            let mut inner = self.inner.lock().unwrap();
            let available = inner.running && Self::capture_available(&inner);
            inner.vn_guide_available = available;
            (available, inner.is_afk, inner.startup_hidden)
        };
        desktop_state::emit_to_window(
            app,
            OVERLAY_MAIN_LABEL,
            "overlay-capture-state",
            &[json!({"available":available})],
        );
        let mut main_revealed = false;
        if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
            if available && !afk && !hidden {
                if !win.is_visible().unwrap_or(false) {
                    // Windows can relocate or resize the hidden overlay HWND during
                    // monitor sleep/wake or display mode changes between polls.
                    if !self.reconcile_main_overlay_bounds(app) {
                        self.position_overlay_window(&win);
                    }
                    #[cfg(any(target_os = "linux", target_os = "macos"))]
                    let _ = window_platform::apply(&win, "showWithoutActivating", &Value::Null);
                    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                    let _ = win.show();
                    // A topmost game can regain the front of the topmost band
                    // while the overlay is hidden. Raise it without taking focus.
                    #[cfg(any(windows, target_os = "macos"))]
                    let _ = window_platform::apply(&win, "moveTop", &Value::Null);
                    main_revealed = true;
                } else {
                    self.reconcile_main_overlay_bounds(app);
                }
            } else {
                let restore = if input_already_reset {
                    None
                } else {
                    let restore = self.overlay_focus_return(&win);
                    self.reset_interactions(app);
                    restore
                };
                let _ = win.hide();
                if !available {
                    if let Some(guide_win) = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL) {
                        let _ = guide_win.hide();
                    }
                }
                if let Some(request) = restore {
                    self.deliver_game_input(app, request);
                }
            }
            // Losing the game stops forwarding. Showing the retained HWND does
            // not restore that flag, so every capture/visibility transition must
            // reconcile input too (including returning from Overlay Settings).
            self.inner.lock().unwrap().last_ignore_mouse = None;
            self.sync_window_ignore_mouse(app);
        }
        self.sync_vn_guide_availability(app, available, main_revealed);
    }

    // ---------- Hotkey Registration & Dispatch ----------

    fn unregister_all_tauri_shortcuts(&self, app: &AppHandle) {
        let accels: Vec<String> = {
            let mut inner = self.inner.lock().unwrap();
            let list: Vec<String> = inner
                .registered_tauri_accelerators
                .keys()
                .cloned()
                .collect();
            inner.registered_tauri_accelerators.clear();
            list
        };
        if accels.is_empty() {
            return;
        }
        let gs = app.global_shortcut();
        for a in accels {
            let _ = gs.unregister(a.as_str());
        }
    }

    fn sync_all_hotkeys(&self, app: &AppHandle) {
        self.update_on_main_thread(app, Self::sync_hotkeys_on_main);
    }

    fn sync_hotkeys_on_main(&self, app: &AppHandle) {
        self.unregister_all_tauri_shortcuts(app);
        if !self.inner.lock().unwrap().running {
            return;
        }

        let (show_hotkey, manual_mode, route_all, app_hotkeys, input_tx) = {
            let inner = self.inner.lock().unwrap();
            let show_hk = inner
                .user_settings
                .get("showHotkey")
                .and_then(Value::as_str)
                .unwrap_or("Shift+Space")
                .trim()
                .to_string();
            let manual = Self::manual_mode(&inner);
            let route_all = inner
                .user_settings
                .get("routeAllHotkeysThroughInputServer")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut list = Vec::new();
            for (key, default_hk) in GLOBAL_HOTKEY_KEYS {
                let enabled = match *key {
                    "gamepadKeyboardHotkey" => {
                        inner.user_settings["gamepadEnabled"] == true
                            && inner.user_settings["gamepadKeyboardEnabled"] == true
                    }
                    "customPageHotkey" => inner.user_settings["customPageEnabled"] == true,
                    "vnGuideToggleHotkey" | "vnGuideNextHotkey" | "vnGuideBackHotkey" => {
                        inner.user_settings["vnGuideEnabled"] == true
                    }
                    _ => true,
                };
                if !enabled {
                    continue;
                }
                let hk = inner
                    .user_settings
                    .get(*key)
                    .and_then(Value::as_str)
                    .unwrap_or(*default_hk)
                    .trim()
                    .to_string();
                if !hk.is_empty() {
                    list.push(((*key).to_string(), hk));
                }
            }
            (show_hk, manual, route_all, list, inner.input_tx.clone())
        };

        let mut server_app_hotkeys: Vec<Value> = Vec::new();
        let mut tauri_registered: HashMap<String, String> = HashMap::new();
        // Tauri's Linux shortcut plugin grabs X11 keys even under XWayland.
        // A successful grab there cannot see keys while a Wayland app has focus.
        let wayland_portal = window_platform::uses_wayland_shortcut_portal();
        let use_wayland_fallback = manual_mode
            && wayland_portal
            && !show_hotkey.is_empty()
            && (is_modifier_only_hotkey(&show_hotkey) || is_mouse_hotkey(&show_hotkey));
        let show_hotkey = if use_wayland_fallback {
            "Shift+Space".to_owned()
        } else {
            show_hotkey
        };

        // Determine manual showHotkey routing
        let manual_needs_input_server = manual_mode
            && (cfg!(windows)
                || wayland_portal
                || route_all
                || is_modifier_only_hotkey(&show_hotkey)
                || is_mouse_hotkey(&show_hotkey)
                || to_tauri_accelerator(&show_hotkey).is_none());

        let mut manual_using_tauri = false;
        if manual_mode && !manual_needs_input_server {
            if let Some(accel) = to_tauri_accelerator(&show_hotkey) {
                let this_c = self.clone();
                match app.global_shortcut().on_shortcut(
                    accel.as_str(),
                    move |app, _shortcut, event| {
                        this_c.on_global_shortcut_event(
                            app,
                            "showHotkey",
                            event.state == ShortcutState::Pressed,
                        );
                    },
                ) {
                    Ok(()) => {
                        tauri_registered.insert(accel, "showHotkey".into());
                        manual_using_tauri = true;
                    }
                    Err(error) => {
                        crate::desktop_log::warn(
                            app,
                            "overlay",
                            format!("Global shortcut '{accel}' for showHotkey failed; falling back to input server: {error}"),
                        );
                    }
                }
            }
        }

        // Route all other app hotkeys
        for (action_key, hk_str) in app_hotkeys {
            if !wayland_portal
                && !route_all
                && !is_mouse_hotkey(&hk_str)
                && !is_modifier_only_hotkey(&hk_str)
            {
                if let Some(accel) = to_tauri_accelerator(&hk_str) {
                    if let std::collections::hash_map::Entry::Vacant(entry) =
                        tauri_registered.entry(accel)
                    {
                        let this_c = self.clone();
                        let act = action_key.clone();
                        match app.global_shortcut().on_shortcut(
                            entry.key().as_str(),
                            move |app, _shortcut, event| {
                                this_c.on_global_shortcut_event(
                                    app,
                                    &act,
                                    event.state == ShortcutState::Pressed,
                                );
                            },
                        ) {
                            Ok(()) => {
                                entry.insert(action_key);
                                continue;
                            }
                            Err(error) => {
                                crate::desktop_log::warn(
                                    app,
                                    "overlay",
                                    format!("Global shortcut '{}' for {action_key} failed; falling back to input server: {error}", entry.key()),
                                );
                            }
                        }
                    }
                }
            }
            if !(use_wayland_fallback && hk_str.eq_ignore_ascii_case(&show_hotkey)) {
                server_app_hotkeys.push(json!({ "id": action_key, "hotkey": hk_str }));
            }
        }

        {
            let mut inner = self.inner.lock().unwrap();
            inner.registered_tauri_accelerators = tauri_registered;
            if manual_using_tauri {
                inner.manual_hotkey_backend = "electron".into();
                inner.manual_hotkey_backend_reason = "tauri-global-shortcut".into();
            } else {
                inner.manual_hotkey_backend = "input_server".into();
                inner.manual_hotkey_backend_reason = if !manual_mode {
                    "manual-mode-disabled".into()
                } else if use_wayland_fallback {
                    "wayland-portal-fallback".into()
                } else if wayland_portal {
                    "wayland-portal".into()
                } else {
                    "input-server".into()
                };
            }
        }

        if let Some(tx) = input_tx {
            let devices = self
                .inner
                .lock()
                .unwrap()
                .user_settings
                .get("gamepadDeviceBlacklist")
                .cloned()
                .unwrap_or(json!([]));
            let _ = tx.send(json!({"type":"configure_device_blacklist","devices":devices}));
            let need_keyboard =
                (manual_mode && !manual_using_tauri) || !server_app_hotkeys.is_empty();
            let features = if need_keyboard {
                json!(["keyboard"])
            } else {
                json!([])
            };
            let _ = tx.send(json!({ "type": "configure_features", "features": features, "gamepadAxes": false }));
            let _ = tx.send(json!({
                "type": "configure_manual_hotkey",
                "enabled": manual_mode && !manual_using_tauri,
                "hotkey": if manual_mode && !manual_using_tauri { show_hotkey } else { String::new() },
            }));
            let _ = tx.send(json!({
                "type": "configure_app_hotkeys",
                "hotkeys": server_app_hotkeys,
            }));
        }
    }

    fn manual_hotkey_signal(
        inner: &mut OverlayInner,
        pressed: bool,
        game_focused: impl FnOnce() -> bool,
    ) -> Option<ManualHotkeyAction> {
        if inner.manual_hotkey.blocked_until_release {
            inner.manual_hotkey.blocked_until_release = pressed;
            return None;
        }
        if pressed && !inner.manual_hotkey.key_down {
            let focus_required = inner
                .user_settings
                .get("requireGameFocusForPushToShow")
                .and_then(Value::as_bool)
                != Some(false)
                || inner
                    .user_settings
                    .get("showHotkey")
                    .and_then(Value::as_str)
                    .is_some_and(is_modifier_only_hotkey);
            // An active overlay can own focus after the initial press. Releases
            // also bypass the focus check so hold and hybrid can finish normally.
            if !Self::capture_available(inner)
                || (focus_required
                    && !(inner.manual_hotkey.active && inner.overlay_focused)
                    && !game_focused())
            {
                inner.manual_hotkey.blocked_until_release = true;
                return None;
            }
        }
        let mode = ManualModeType::from_settings(&inner.user_settings);
        inner
            .manual_hotkey
            .signal(mode, pressed, inner.yomitan_showing)
    }

    fn handle_manual_hotkey(&self, app: &AppHandle, pressed: bool) {
        let (transition, dropped_reason) = {
            let mut inner = self.inner.lock().unwrap();
            if !Self::manual_mode(&inner) || inner.hotkey_suppressed_for_input_test {
                return;
            }
            let was_blocked = inner.manual_hotkey.blocked_until_release;
            let was_down = inner.manual_hotkey.key_down;
            let capture_ok = Self::capture_available(&inner);
            let target = inner.target_hwnd.filter(|&id| id != 0);
            let target_pid = inner.game_state.pid.filter(|&pid| pid != 0);
            let reported_focused = inner.game_state.state == "active";
            let transition = Self::manual_hotkey_signal(&mut inner, pressed, || {
                resolve_manual_hotkey_focus(
                    cfg!(target_os = "macos"),
                    window_platform::uses_wayland_shortcut_portal(),
                    target,
                    target_pid,
                    reported_focused,
                    window_platform::is_capture_target_focused,
                    window_platform::is_capture_pid_focused,
                )
            });
            #[cfg(windows)]
            if transition == Some(ManualHotkeyAction::SetActive(true)) {
                inner.manual_hotkey.activation_window = window_platform::foreground_window_id();
            }
            let dropped = if pressed && !was_down && !was_blocked && inner.manual_hotkey.blocked_until_release {
                Some(if !capture_ok {
                    "capture unavailable".to_owned()
                } else {
                    format!(
                        "game window not focused (target={target:?}, pid={target_pid:?}, state={})",
                        inner.game_state.state
                    )
                })
            } else {
                None
            };
            (transition, dropped)
        };
        if let Some(reason) = dropped_reason {
            crate::desktop_log::info(
                app,
                "overlay",
                format!("Manual show hotkey ignored: {reason}"),
            );
        }
        match transition {
            Some(ManualHotkeyAction::SetActive(active)) => {
                self.emit_manual_hotkey_state(app, active)
            }
            Some(ManualHotkeyAction::CheckPopup(id)) => {
                let host = self.clone();
                let app_handle = app.clone();
                if let Some(window) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                    let evaluation = window.eval_with_callback(
                        "window.isManualLookupVisible?.() === true",
                        move |result| {
                            // WebView2 invokes this on the UI thread. Releasing input can
                            // synchronously wait for window operations on that same thread.
                            let host = host.clone();
                            let app = app_handle.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                host.finish_manual_popup_check(&app, id, result == "true");
                            });
                        },
                    );
                    if evaluation.is_ok() {
                        return;
                    }
                }
                self.finish_manual_popup_check(app, id, false);
            }
            None => {}
        }
    }

    fn finish_manual_popup_check(&self, app: &AppHandle, id: u64, visible: bool) {
        let release = {
            let mut inner = self.inner.lock().unwrap();
            let mode = ManualModeType::from_settings(&inner.user_settings);
            let visible = visible || inner.yomitan_showing;
            inner.manual_hotkey.finish_popup_check(id, mode, visible)
        };
        if release {
            self.emit_manual_hotkey_state(app, false);
        }
    }

    fn on_global_shortcut_event(&self, app: &AppHandle, action_key: &str, pressed: bool) {
        if action_key == "showHotkey" {
            self.handle_manual_hotkey(app, pressed);
            return;
        }

        if !pressed {
            return;
        }
        self.dispatch_app_hotkey(app, action_key);
    }

    fn dispatch_app_hotkey(&self, app: &AppHandle, action_key: &str) {
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.hotkey_suppressed_for_input_test {
                return;
            }
            let now = Instant::now();
            if inner
                .shortcut_cooldowns
                .get(action_key)
                .is_some_and(|last| now.duration_since(*last) < HOTKEY_COOLDOWN)
            {
                return;
            }
            inner.shortcut_cooldowns.insert(action_key.to_string(), now);
        }

        match action_key {
            "toggleClickThroughHotkey" => {
                let next = {
                    let inner = self.inner.lock().unwrap();
                    !(inner.user_settings.get("textHoverClickThrough") == Some(&json!(true)))
                };
                self.apply_setting_updates(
                    app,
                    Map::from_iter([("textHoverClickThrough".into(), json!(next))]),
                    true,
                );
            }
            "toggleFuriganaHotkey" => {
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_MAIN_LABEL,
                    "toggle-furigana-visibility",
                    &[],
                );
            }
            "translateHotkey" => {
                if let Err(error) = self.request_or_toggle_translation(app) {
                    desktop_state::emit_to_window(
                        app,
                        OVERLAY_MAIN_LABEL,
                        "translation-error",
                        &[json!({"error":error})],
                    );
                }
            }
            "liveStatsToggleHotkey" => {
                let next = {
                    let mut inner = self.inner.lock().unwrap();
                    let stats = inner.user_settings["showLiveStats"] != false;
                    let goals =
                        inner.user_settings["showLiveGoals"] != false && inner.goals_available;
                    let signature = |mode: &str| {
                        (
                            stats && matches!(mode, "stats" | "all"),
                            goals && matches!(mode, "goals" | "all"),
                        )
                    };
                    let current = signature(
                        inner
                            .user_settings
                            .get("liveStatsVisibilityMode")
                            .and_then(Value::as_str)
                            .unwrap_or("all"),
                    );
                    let mut modes: Vec<&str> = Vec::new();
                    for mode in ["stats", "goals", "hidden", "all"] {
                        let sig = signature(mode);
                        if (mode == "hidden" || sig != (false, false))
                            && !modes.iter().any(|m| signature(m) == sig)
                        {
                            modes.push(mode);
                        }
                    }
                    let next = modes[(modes
                        .iter()
                        .position(|m| signature(m) == current)
                        .map(|i| i + 1)
                        .unwrap_or(0))
                        % modes.len()];
                    inner
                        .user_settings
                        .insert("liveStatsVisibilityMode".into(), json!(next));
                    next
                };
                self.broadcast_settings_update(
                    app,
                    &Map::from_iter([("liveStatsVisibilityMode".into(), json!(next))]),
                );
            }
            "toggleWindowHotkey" => {
                desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "toggle-main-box", &[]);
            }
            "minimizeHotkey" => {
                if self.inner.lock().unwrap().active_aux_window.is_some() {
                    return;
                }
                let was_afk = self.inner.lock().unwrap().is_afk;
                self.wake_activity(app);
                if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                    if was_afk || win.is_minimized().unwrap_or(false) {
                        let _ = win.unminimize();
                        self.position_overlay_window(&win);
                        let _ = win.show();
                    } else {
                        let _ = win.minimize();
                    }
                }
            }
            "yomitanSettingsHotkey" => {
                self.open_dictionary_settings(app, false);
            }
            "overlaySettingsHotkey" => {
                let app_c = app.clone();
                let this_c = self.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = this_c.open_settings(&app_c, None).await;
                });
            }
            "texthookerHotkey" => {
                let app_c = app.clone();
                let this_c = self.clone();
                tauri::async_runtime::spawn(async move {
                    let active = this_c.inner.lock().unwrap().active_aux_window.as_deref()
                        == Some(OVERLAY_TEXTHOOKER_LABEL)
                        || app_c
                            .get_webview_window(OVERLAY_TEXTHOOKER_LABEL)
                            .is_some_and(|w| w.is_visible().unwrap_or(false));
                    if active {
                        this_c.hide_aux_window(&app_c, OVERLAY_TEXTHOOKER_LABEL);
                    } else if let Err(error) = this_c.open_texthooker(&app_c) {
                        crate::desktop_log::warn(
                            &app_c,
                            "overlay",
                            format!("Failed opening texthooker window: {error}"),
                        );
                    }
                });
            }
            "customPageHotkey" => {
                let app_c = app.clone();
                let this_c = self.clone();
                tauri::async_runtime::spawn(async move {
                    this_c.toggle_custom_page(&app_c);
                });
            }
            "vnGuideToggleHotkey" | "vnGuideNextHotkey" | "vnGuideBackHotkey" => {
                if !Self::capture_available(&self.inner.lock().unwrap()) {
                    return;
                }
                let action = match action_key {
                    "vnGuideToggleHotkey" => "toggle",
                    "vnGuideNextHotkey" => "next",
                    _ => "back",
                };
                let app_c = app.clone();
                let this_c = self.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = this_c.vn_guide_command(&app_c, action, None).await;
                });
            }
            "gamepadKeyboardHotkey" => {
                if self.inner.lock().unwrap().active_aux_window.is_some() {
                    return;
                }
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_MAIN_LABEL,
                    "gamepad-toggle-navigation",
                    &[json!({ "source": "hotkey" })],
                );
            }
            _ => {}
        }
    }

    fn emit_manual_hotkey_state(&self, app: &AppHandle, is_active: bool) {
        self.set_process_pause("manual_hotkey", is_active);
        self.sync_interaction_reveal(app, "hotkey");
    }

    fn sync_interaction_reveal(&self, app: &AppHandle, source: &str) {
        let Some(is_active) = Self::reveal_transition(&mut self.inner.lock().unwrap()) else {
            return;
        };
        let mut defer = false;
        if is_active {
            self.wake_activity(app);
            let (request_background, scan_on_activation) = {
                let mut inner = self.inner.lock().unwrap();
                if !Self::interaction_active(&inner) {
                    return;
                }
                // Until the first fresh hit test, let the original click go
                // to the game. Never replay a button press from the WebView.
                if Self::toggle_mouse_routing(&inner) {
                    inner.text_hover_ignoring = Some(true);
                    inner.magpie_hovering = false;
                }
                let background = inner.user_settings["manual_mode_desktop_background"]
                    .as_str()
                    .unwrap_or("off");
                let manual_mode = Self::manual_mode(&inner);
                let neutral = Self::focus_neutral_manual_mode(&inner);
                let request_background = manual_mode && background != "off";
                defer = manual_mode && background == "on_demand" && !neutral;
                if manual_mode && !neutral {
                    inner.manual_focus_deadline =
                        Some(Instant::now() + Duration::from_millis(if defer { 650 } else { 0 }));
                }
                let scan_on_activation = inner.user_settings["scan_on_overlay_activation"] == true;
                (request_background, scan_on_activation)
            };
            if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
                // Queue scan before background so scan's generation bump does not invalidate
                // the background capture (the worker drains background before pending scan).
                if scan_on_activation {
                    let _ = overlay.command(
                        OVERLAY_MAIN_LABEL,
                        json!({
                            "action": "scan",
                            "retries": 5,
                            "manual": true,
                            "source": "hotkey",
                        }),
                    );
                }
                if request_background {
                    let _ = overlay.command(
                        OVERLAY_MAIN_LABEL,
                        json!({ "action": "background", "manual": true }),
                    );
                }
            }
        } else {
            self.inner.lock().unwrap().manual_focus_deadline = None;
            if app
                .get_webview_window(OVERLAY_MAIN_LABEL)
                .is_some_and(|window| window_platform::is_foreground_window(&window))
            {
                self.restore_game_focus(app);
            }
        }
        if self.inner.lock().unwrap().interaction_revealed != is_active {
            return;
        }
        desktop_state::emit_to_window(
            app,
            OVERLAY_MAIN_LABEL,
            "show-overlay-hotkey",
            &[
                json!(is_active),
                json!({ "source": source, "deferRevealForBackground":defer }),
            ],
        );
        if is_active && !defer {
            self.finish_manual_focus(app);
        }
        self.sync_window_ignore_mouse(app);
        #[cfg(not(windows))]
        if is_active {
            self.track_manual_input(app);
        }
    }

    // Unlike WebView2, a click-through AppKit or X11 window stops receiving
    // mouse moves. Sample only while a manual session needs them. Wayland
    // instead lets the compositor route input through the GTK input region.
    #[cfg(not(windows))]
    fn track_manual_input(&self, app: &AppHandle) {
        let (press, track_pointer, neutral) = {
            let inner = self.inner.lock().unwrap();
            if !inner.manual_hotkey.active || Self::linux_uses_regions(&inner) {
                return;
            }
            (
                inner.manual_hotkey.press_id,
                Self::toggle_mouse_routing(&inner),
                Self::focus_neutral_manual_mode(&inner),
            )
        };
        if !track_pointer && !neutral {
            return;
        }
        let Some(window) = app.get_webview_window(OVERLAY_MAIN_LABEL) else {
            return;
        };
        let host = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut pacer = PointerPacer::default();
            let mut next_focus = Instant::now();
            let mut game_was_focused = false;
            #[cfg(target_os = "linux")]
            let mut focus = gsm_capture::linux::WindowFocus::default();
            loop {
                let (sample, check_focus) = {
                    let inner = host.inner.lock().unwrap();
                    if !inner.running
                        || !inner.manual_hotkey.active
                        || inner.manual_hotkey.press_id != press
                    {
                        break;
                    }
                    let sample = Self::toggle_mouse_routing(&inner);
                    #[cfg(target_os = "linux")]
                    let target = inner.target_hwnd.and_then(|hwnd| u32::try_from(hwnd).ok());
                    #[cfg(target_os = "macos")]
                    let target = inner.game_state.pid;
                    (
                        sample,
                        target.filter(|_| {
                            neutral && !inner.overlay_focused && Instant::now() >= next_focus
                        }),
                    )
                };
                if let Some(target) = check_focus {
                    next_focus = Instant::now() + Duration::from_millis(100);
                    #[cfg(target_os = "linux")]
                    let focused = focus.sample(target);
                    #[cfg(target_os = "macos")]
                    let focused = window_platform::macos_frontmost_pid().map(|pid| pid == target);
                    if game_was_focused && focused == Some(false) {
                        host.reset_interactions_for(&app, InteractionReset::FocusLost);
                        break;
                    }
                    game_was_focused |= focused == Some(true);
                }
                if !sample {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
                let (tx, rx) = tokio::sync::oneshot::channel();
                let win = window.clone();
                if window
                    .run_on_main_thread(move || {
                        let _ = tx.send(window_platform::overlay_pointer(&win));
                    })
                    .is_err()
                {
                    break;
                }
                if let Ok(Some(point)) = rx.await {
                    let now = Instant::now();
                    if pacer.observe(point, now) {
                        host.handle_window_pointer(
                            &app,
                            OVERLAY_MAIN_LABEL,
                            &json!({
                                "x": point.x, "y": point.y, "buttons": point.buttons,
                                "shiftKey": point.shift, "ctrlKey": point.ctrl,
                                "altKey": point.alt, "metaKey": point.meta,
                            }),
                        );
                        pacer.published(now);
                    }
                }
                tokio::time::sleep(crate::overlay_pointer::ACTIVE_INTERVAL).await;
            }
        });
    }

    fn open_dictionary_settings(&self, app: &AppHandle, jiten_tab: bool) {
        if jiten_tab {
            let app_c = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(dm) = app_c.try_state::<DictionaryManager>() {
                    if let Err(error) = dm.open_jiten_options(&app_c).await {
                        crate::desktop_log::warn(
                            &app_c,
                            "overlay",
                            format!("Jiten settings: {error}"),
                        );
                    }
                }
            });
            return;
        }
        let app_c = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(dm) = app_c.try_state::<DictionaryManager>() {
                if dm.open_selected_extension_options(&app_c).await.is_ok() {
                    return;
                }
            }
            if let Some(host) = app_c.try_state::<OverlayHost>() {
                let _ = host.open_settings(&app_c, Some("general")).await;
            }
        });
    }

    fn toggle_custom_page(&self, app: &AppHandle) {
        if let Some(win) = app.get_webview_window(OVERLAY_CUSTOM_PAGE_LABEL) {
            let active = self.inner.lock().unwrap().active_aux_window.as_deref()
                == Some(OVERLAY_CUSTOM_PAGE_LABEL)
                || win.is_visible().unwrap_or(false);
            if active {
                self.hide_aux_window(app, OVERLAY_CUSTOM_PAGE_LABEL);
            } else if let Err(error) = self.activate_aux_window(app, OVERLAY_CUSTOM_PAGE_LABEL, &win) {
                crate::desktop_log::warn(
                    app,
                    "overlay",
                    format!("Failed showing custom page window: {error}"),
                );
            }
            return;
        }
        let (configured_url, saved_url, custom_profile_dir) = {
            let inner = self.inner.lock().unwrap();
            let enabled = inner
                .user_settings
                .get("customPageEnabled")
                .and_then(Value::as_bool)
                == Some(true);
            let url_str = inner
                .user_settings
                .get("customPageUrl")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if !enabled || url_str.is_empty() {
                return;
            }
            let normalized = normalize_custom_page_url(&url_str).unwrap_or_else(|| url_str.clone());
            let saved = inner
                .user_settings
                .get("customPageLastUrls")
                .and_then(|v| v.get(&normalized))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| inner.custom_page_saved_urls.get(&normalized).cloned());
            let prof = inner.overlay_data_dir.join("custom-pages");
            (url_str, saved, prof)
        };

        let Some(norm_url) =
            normalize_custom_page_url(saved_url.as_deref().unwrap_or(&configured_url))
                .or_else(|| normalize_custom_page_url(&configured_url))
        else {
            return;
        };
        let Ok(parsed) = url::Url::parse(&norm_url) else {
            return;
        };

        // Only window-local keyboard actions, with a separate web profile.
        let _ = std::fs::create_dir_all(&custom_profile_dir);
        let navigation_app = app.clone();
        let builder =
            WebviewWindowBuilder::new(app, OVERLAY_CUSTOM_PAGE_LABEL, WebviewUrl::External(parsed))
                .title("Custom Page")
                .window_classname(OVERLAY_CUSTOM_PAGE_LABEL)
                .decorations(false)
                .shadow(false)
                .resizable(false)
                .initialization_script(AUX_WINDOW_SCRIPT)
                .always_on_top(true)
                .skip_taskbar(true)
                .visible(false)
                .on_navigation(|target| matches!(target.scheme(), "http" | "https"))
                .on_new_window(move |target, _| {
                    if matches!(target.scheme(), "http" | "https") {
                        if let Some(window) =
                            navigation_app.get_webview_window(OVERLAY_CUSTOM_PAGE_LABEL)
                        {
                            let _ = window.navigate(target);
                        }
                    }
                    tauri::webview::NewWindowResponse::Deny
                });
        let Ok(builder) =
            dictionary_host::apply_profile_data_directory(builder, &custom_profile_dir)
        else {
            return;
        };
        if let Ok(window) = builder.build() {
            self.install_aux_window(app, &window);
            if let Err(error) = self.activate_aux_window(app, OVERLAY_CUSTOM_PAGE_LABEL, &window) {
                crate::desktop_log::warn(
                    app,
                    "overlay",
                    format!("Failed showing custom page window: {error}"),
                );
            }
        }
    }

    // ---------- VN-Guide Async Control ----------

    fn publish_vn_guide(&self, app: &AppHandle, snap: &Value) {
        self.sync_vn_guide_windows(app, snap);
        desktop_state::emit_to_window(
            app,
            OVERLAY_SETTINGS_LABEL,
            "vn-guide-state",
            std::slice::from_ref(snap),
        );
    }

    async fn finish_vn_guide_update(&self, app: &AppHandle, check: GuideUpdateCheck) -> Value {
        let result = check.run().await;
        let (changed, snap) = {
            let mut guard = self.vn_guide.lock().await;
            let Some(ctrl) = guard.as_mut() else {
                return Value::Null;
            };
            let mut changed = ctrl.finish_update_check(result);
            if self.reconcile_vn_guide_ctrl_available(ctrl, None) {
                changed = true;
            }
            (changed, ctrl.snapshot())
        };
        if changed {
            self.publish_vn_guide(app, &snap);
        }
        snap
    }

    fn vn_guide_capture_available(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        inner.running && Self::capture_available(&inner)
    }

    fn reconcile_vn_guide_ctrl_available(
        &self,
        ctrl: &mut VnGuideController,
        scene: Option<&str>,
    ) -> bool {
        let available = self.vn_guide_capture_available();
        let mut changed = ctrl.set_available(available, scene);
        if available && self.replay_pending_vn_guide_payload(ctrl) {
            changed = true;
        }
        changed
    }

    fn sync_vn_guide_availability(&self, app: &AppHandle, available: bool, main_revealed: bool) {
        if !available {
            if let Some(guide_win) = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL) {
                if guide_win.is_visible().unwrap_or(false) {
                    let _ = guide_win.hide();
                }
            }
            let mut inner = self.inner.lock().unwrap();
            inner.last_vn_guide_bounds = None;
            inner.last_vn_guide_hud_snap = None;
            inner.last_vn_guide_ignore = None;
            inner.vn_guide_hovering = false;
        }
        let Ok(mut guard) = self.vn_guide.try_lock() else {
            return;
        };
        let Some(ctrl) = guard.as_mut() else {
            return;
        };
        let changed = self.reconcile_vn_guide_ctrl_available(ctrl, None);
        let snap = ctrl.snapshot();
        drop(guard);
        if changed {
            self.publish_vn_guide(app, &snap);
        } else if !available {
            self.sync_vn_guide_windows(app, &snap);
        } else if snap["visible"] == true {
            let guide_win = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL);
            let self_hwnd = Self::window_hwnd_u64(guide_win.as_ref());
            let hidden_by_window = {
                let inner = self.inner.lock().unwrap();
                Self::resolve_vn_guide_state(&inner, &snap, self_hwnd).is_none()
            };
            let needs_show = !hidden_by_window
                && (main_revealed
                    || !guide_win.is_some_and(|w| w.is_visible().unwrap_or(false)));
            if needs_show {
                self.sync_vn_guide_windows(app, &snap);
            }
        }
    }

    fn is_cacheable_vn_guide_payload(payload: &Value) -> bool {
        payload.get("type").and_then(Value::as_str) == Some("word_coordinates")
            && payload.get("supplemental").and_then(Value::as_bool) != Some(true)
            && payload
                .get("data")
                .and_then(Value::as_array)
                .is_some_and(|d| !d.is_empty())
    }

    fn replay_pending_vn_guide_payload(&self, ctrl: &mut VnGuideController) -> bool {
        if !ctrl.is_available() {
            return false;
        }
        let pending = self.inner.lock().unwrap().pending_vn_guide_payload.take();
        pending.is_some_and(|payload| ctrl.observe(&payload))
    }

    fn maintain_vn_guide(&self, app: &AppHandle) {
        // A source load must not hold up unrelated overlay maintenance.
        let Ok(mut guard) = self.vn_guide.try_lock() else {
            return;
        };
        let Some(ctrl) = guard.as_mut() else {
            return;
        };
        let changed = self.reconcile_vn_guide_ctrl_available(ctrl, None);
        let check = if ctrl.needs_periodic_update_check() {
            ctrl.begin_update_check(false)
        } else {
            None
        };
        let snap = ctrl.snapshot();
        drop(guard);
        // Also keep a visible card on the selected monitor and above lookup windows.
        if changed || check.is_some() {
            self.publish_vn_guide(app, &snap);
        } else if snap["visible"] == true {
            self.sync_vn_guide_windows(app, &snap);
        }
        if let Some(check) = check {
            let host = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                host.finish_vn_guide_update(&app, check).await;
            });
        }
    }

    async fn reconfigure_vn_guide(&self, app: &AppHandle, refresh: bool) {
        self.ensure_vn_guide_initialized(app).await;
        let snap = {
            let mut guard = self.vn_guide.lock().await;
            // Read after acquiring the controller so queued updates cannot restore stale selections.
            let settings = self.inner.lock().unwrap().user_settings.clone();
            let Some(ctrl) = guard.as_mut() else {
                return;
            };
            ctrl.configure(&settings, refresh).await;
            self.reconcile_vn_guide_ctrl_available(ctrl, None);
            ctrl.snapshot()
        };
        self.sync_vn_guide_windows(app, &snap);
        desktop_state::emit_to_window(app, OVERLAY_SETTINGS_LABEL, "vn-guide-state", &[snap]);
    }

    async fn sync_vn_guide_capture(&self, app: &AppHandle, _available: bool, scene: Option<&str>) {
        self.ensure_vn_guide_initialized(app).await;
        let mut guard = self.vn_guide.lock().await;
        let Some(ctrl) = guard.as_mut() else {
            return;
        };
        let (patch, settings) = {
            let mut inner = self.inner.lock().unwrap();
            let patch = if let Some(scene) = scene
                .filter(|s| !s.trim().is_empty())
                .filter(|s| inner.vn_guide_scene.as_deref() != Some(*s))
            {
                let profile = backend_profile_name(&inner.profile_state).to_owned();
                let patch = select_guide_scene(&mut inner.user_settings, scene, &profile);
                inner.vn_guide_scene = Some(scene.to_owned());
                Self::persist_user_settings_locked(&inner);
                patch
            } else {
                Map::new()
            };
            (patch, inner.user_settings.clone())
        };
        if !patch.is_empty() {
            self.inner.lock().unwrap().pending_vn_guide_payload = None;
            ctrl.set_available(false, scene);
            self.sync_vn_guide_windows(app, &ctrl.snapshot());
            self.broadcast_settings_update(app, &patch);
        }
        ctrl.configure(&settings, false).await;
        let changed = self.reconcile_vn_guide_ctrl_available(ctrl, scene);
        if changed || !patch.is_empty() {
            let snap = ctrl.snapshot();
            self.sync_vn_guide_windows(app, &snap);
            desktop_state::emit_to_window(app, OVERLAY_SETTINGS_LABEL, "vn-guide-state", &[snap]);
        }
    }

    async fn vn_guide_catalogue(&self, app: &AppHandle, request: &Value) -> Value {
        self.ensure_loaded(app);
        let selected = if request["chooseFolder"] == true {
            let Some(folder) = rfd::AsyncFileDialog::new()
                .set_title("Choose a guide catalogue folder")
                .pick_folder()
                .await
            else {
                return json!({"cancelled":true});
            };
            Some(folder.path().to_string_lossy().into_owned())
        } else {
            request
                .get("source")
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        let (saved, data_dir) = {
            let inner = self.inner.lock().unwrap();
            (
                inner
                    .user_settings
                    .get("vnGuideCatalogueSource")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                inner.overlay_data_dir.clone(),
            )
        };
        let source = match validated_catalogue_source(Some(selected.as_deref().unwrap_or(&saved))) {
            Ok(source) => source,
            Err(error) => return json!({"source":saved,"guides":[],"error":error}),
        };
        if selected.is_some() {
            self.apply_setting_updates(
                app,
                serde_json::from_value(json!({"vnGuideCatalogueSource":source})).unwrap(),
                false,
            );
        }
        // Catalogue refreshes can involve many requests; keep playback/selection responsive.
        let mut guard = self.vn_catalogue.lock().await;
        let store = guard.get_or_insert_with(|| GuideStore::new(Self::http_client(app), &data_dir));
        match store
            .list_catalogue(Some(&source), request["refresh"] == true)
            .await
        {
            Ok(result) => json!({"source":source,"guides":result.guides,"warning":result.warning}),
            Err(error) => json!({"source":source,"guides":[],"error":error}),
        }
    }

    async fn vn_guide_command(
        &self,
        app: &AppHandle,
        action: &str,
        value: Option<&Value>,
    ) -> Result<Value, String> {
        self.ensure_vn_guide_initialized(app).await;

        if action == "check-updates" {
            let (check, snap) = {
                let mut guard = self.vn_guide.lock().await;
                let ctrl = guard.as_mut().ok_or("VN Guide not initialized")?;
                (ctrl.begin_update_check(true), ctrl.snapshot())
            };
            self.publish_vn_guide(app, &snap);
            return Ok(match check {
                Some(check) => self.finish_vn_guide_update(app, check).await,
                None => snap,
            });
        }

        let mut imported = None;
        if matches!(action, "select-guide" | "choose-local" | "use-custom-page") {
            let url = match action {
                "choose-local" => {
                    let Some(folder) = rfd::AsyncFileDialog::new()
                        .set_title("Choose a game guide folder containing guide.json")
                        .pick_folder()
                        .await
                    else {
                        return Ok(self.vn_guide.lock().await.as_ref().unwrap().snapshot());
                    };
                    folder.path().to_string_lossy().into_owned()
                }
                "use-custom-page" => {
                    let current_url = app
                        .get_webview_window(OVERLAY_CUSTOM_PAGE_LABEL)
                        .and_then(|win| win.url().ok())
                        .map(|url| url.to_string());
                    let inner = self.inner.lock().unwrap();
                    let configured = inner
                        .user_settings
                        .get("customPageUrl")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let configured = normalize_custom_page_url(configured).unwrap_or_default();
                    current_url
                        .or_else(|| inner.custom_page_saved_urls.get(&configured).cloned())
                        .or_else(|| {
                            inner
                                .user_settings
                                .get("customPageLastUrls")?
                                .get(&configured)?
                                .as_str()
                                .map(str::to_owned)
                        })
                        .unwrap_or(configured)
                }
                _ => value
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned(),
            };
            let source = match parse_guide_url(&url) {
                Ok(source) => source,
                Err(error) => {
                    let mut snap = self.vn_guide.lock().await.as_ref().unwrap().snapshot();
                    snap["error"] = json!(error);
                    return Ok(snap);
                }
            };
            let mut patch = Map::new();
            patch.insert("vnGuideUrl".into(), json!(url));
            patch.insert("vnGuideRoute".into(), json!(""));
            patch.insert("vnGuideEnabled".into(), json!(true));
            self.apply_setting_updates(app, patch, false);
            imported = Some((url, source));
        }

        let (snap, switched_route) = {
            let mut guard = self.vn_guide.lock().await;
            let settings = self.inner.lock().unwrap().user_settings.clone();
            let ctrl = guard.as_mut().ok_or("VN Guide not initialized")?;
            let (_, switched_route) = if let Some((url, source)) = imported {
                let snap = ctrl.configure(&settings, false).await;
                if settings.get("vnGuideUrl").and_then(Value::as_str) == Some(&url) {
                    if let Some(step) = source
                        .step
                        .filter(|step| (*step as u64) < snap["total"].as_u64().unwrap_or(0))
                    {
                        ctrl.command("jump", Some(&json!(step)), &settings).await
                    } else {
                        (snap, None)
                    }
                } else {
                    (snap, None)
                }
            } else {
                ctrl.command(action, value, &settings).await
            };
            self.reconcile_vn_guide_ctrl_available(ctrl, None);
            (ctrl.snapshot(), switched_route)
        };
        if let Some(new_route) = switched_route {
            let mut patch = Map::new();
            patch.insert("vnGuideRoute".into(), json!(new_route));
            self.apply_setting_updates(app, patch, false);
        }
        self.sync_vn_guide_windows(app, &snap);
        desktop_state::emit_to_window(
            app,
            OVERLAY_SETTINGS_LABEL,
            "vn-guide-state",
            std::slice::from_ref(&snap),
        );
        Ok(snap)
    }

    fn window_hwnd_u64(win: Option<&tauri::WebviewWindow>) -> Option<u64> {
        #[cfg(windows)]
        {
            win.and_then(|w| w.hwnd().ok()).map(|h| h.0 as usize as u64)
        }
        #[cfg(not(windows))]
        {
            let _ = win;
            None
        }
    }

    fn resolve_vn_guide_state(
        inner: &OverlayInner,
        snap: &Value,
        self_hwnd: Option<u64>,
    ) -> Option<(i32, i32, u32, u32, f64, f64)> {
        if vn_guide_hidden_for_window_move(inner.last_window_state.as_ref(), snap) {
            return None;
        }
        let disp = Self::resolve_display(inner);
        let placement = resolve_vn_guide_physical_placement(
            &inner.displays,
            disp.as_ref(),
            inner.last_window_state.as_ref(),
            inner.magpie_info.as_ref(),
            snap,
        );
        let hide_covered = inner.user_settings.get("hideCoveredText") != Some(&json!(false));
        let dragging = inner.vn_guide_drag_origin.is_some();
        if vn_guide_hidden_for_occlusion(
            inner.last_window_state.as_ref(),
            hide_covered,
            dragging,
            placement.0,
            placement.1,
            placement.2,
            placement.3,
            self_hwnd,
        ) {
            return None;
        }
        Some(placement)
    }

    fn sync_vn_guide_bounds(&self, app: &AppHandle) {
        let Ok(guard) = self.vn_guide.try_lock() else {
            return;
        };
        let Some(ctrl) = guard.as_ref() else {
            return;
        };
        let snap = ctrl.snapshot();
        drop(guard);
        if snap["visible"] != true {
            return;
        }
        {
            let inner = self.inner.lock().unwrap();
            if !inner.running || !Self::capture_available(&inner) {
                return;
            }
        }
        let guide_win = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL);
        let self_hwnd = Self::window_hwnd_u64(guide_win.as_ref());
        let guide_visible = guide_win
            .as_ref()
            .is_some_and(|w| w.is_visible().unwrap_or(false));
        let guide_bounds = guide_win
            .as_ref()
            .filter(|_| guide_visible)
            .and_then(window_platform::window_physical_bounds);
        let unchanged = {
            let inner = self.inner.lock().unwrap();
            if !inner.running || !Self::capture_available(&inner) {
                return;
            }
            match Self::resolve_vn_guide_state(&inner, &snap, self_hwnd) {
                None => inner.last_vn_guide_bounds.is_none() && !guide_visible,
                Some((px, py, pw, ph, _, hud_scale)) => {
                    let key = (px, py, pw, ph, (hud_scale * 100.0).round() as u32);
                    let at_bounds = inner.vn_guide_drag_origin.is_some()
                        || guide_bounds.is_none_or(|actual| actual == (px, py, pw, ph));
                    inner.last_vn_guide_bounds == Some(key) && guide_visible && at_bounds
                }
            }
        };
        if !unchanged {
            let _ = self.sync_vn_guide_windows(app, &snap);
        }
    }

    fn vn_guide_ignore_cursor_payload(snap: &Value, hovering: bool) -> Value {
        let is_text = snap["displayStyle"] == "text";
        let hover_controls = is_text && snap["hoverControls"] == true;
        let ignore = is_text && !(hover_controls && hovering);
        json!({
            "ignore": ignore,
            "forward": hover_controls,
        })
    }

    fn handle_vn_guide_hover(&self, app: &AppHandle, hovering: bool) {
        let (is_text, hover_controls_enabled, next_hovering, changed, magpie_active) = {
            let mut inner = self.inner.lock().unwrap();
            let is_text = inner
                .user_settings
                .get("vnGuideDisplayStyle")
                .and_then(Value::as_str)
                == Some("text");
            let hover_controls_enabled = inner.running
                && Self::capture_available(&inner)
                && is_text
                && inner
                    .user_settings
                    .get("vnGuideHoverControls")
                    .and_then(Value::as_bool)
                    == Some(true);
            let next_hovering = hover_controls_enabled && hovering;
            let changed = inner.vn_guide_hovering != next_hovering;
            inner.vn_guide_hovering = next_hovering;
            (
                is_text,
                hover_controls_enabled,
                next_hovering,
                changed,
                inner.magpie_info.is_some(),
            )
        };
        if !changed {
            return;
        }
        if let Some(win) = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL) {
            let payload = json!({
                "ignore": is_text && !(hover_controls_enabled && next_hovering),
                "forward": hover_controls_enabled,
            });
            self.inner.lock().unwrap().last_vn_guide_ignore = Some(payload.clone());
            let _ = window_platform::apply(&win, "ignoreCursor", &payload);
            if next_hovering && magpie_active {
                let _ = win.set_always_on_top(true);
                let _ = window_platform::apply(&win, "moveTop", &Value::Null);
            }
        }
    }

    fn sync_vn_guide_windows(&self, app: &AppHandle, snap: &Value) -> Value {
        let guide_win = app.get_webview_window(OVERLAY_VN_GUIDE_LABEL);
        let self_hwnd = Self::window_hwnd_u64(guide_win.as_ref());
        let actual_guide_bounds = guide_win
            .as_ref()
            .and_then(window_platform::window_physical_bounds);
        let (placement_and_changed, click_through_change, hovering) = {
            let mut inner = self.inner.lock().unwrap();
            let capture_ok = inner.running && Self::capture_available(&inner);
            let active = capture_ok && snap["choiceClickThrough"] == true;
            let changed = active != inner.vn_guide_choice_click_through;
            if changed {
                inner.vn_guide_choice_click_through = active;
                inner.magpie_pointer_pending = None;
            }
            let hover_controls_enabled =
                snap["displayStyle"] == "text" && snap["hoverControls"] == true;
            let placement = if capture_ok && snap["visible"] == true {
                Self::resolve_vn_guide_state(&inner, snap, self_hwnd)
            } else {
                None
            };
            let result = if let Some(placement) = placement {
                if !hover_controls_enabled {
                    inner.vn_guide_hovering = false;
                }
                let next_bounds = Some((
                    placement.0,
                    placement.1,
                    placement.2,
                    placement.3,
                    (placement.5 * 100.0).round() as u32,
                ));
                let bounds_drifted = inner.vn_guide_drag_origin.is_none()
                    && actual_guide_bounds.is_some_and(|actual| {
                        actual != (placement.0, placement.1, placement.2, placement.3)
                    });
                let bounds_changed = inner.last_vn_guide_bounds != next_bounds || bounds_drifted;
                inner.last_vn_guide_bounds = next_bounds;
                Some((placement, bounds_changed))
            } else {
                inner.last_vn_guide_bounds = None;
                inner.last_vn_guide_hud_snap = None;
                inner.last_vn_guide_ignore = None;
                inner.vn_guide_drag_origin = None;
                inner.vn_guide_hovering = false;
                None
            };
            (result, changed.then_some(active), inner.vn_guide_hovering)
        };
        if let Some(active) = click_through_change {
            self.sync_window_ignore_mouse(app);
            desktop_state::emit_to_window(
                app,
                OVERLAY_MAIN_LABEL,
                "vn-guide-choice-click-through",
                &[json!(active)],
            );
        }
        let Some(((phys_x, phys_y, phys_w, phys_h, scale_factor, hud_scale), bounds_changed)) =
            placement_and_changed
        else {
            if let Some(win) = guide_win {
                if win.is_visible().unwrap_or(false) {
                    let mut hidden_snap = snap.clone();
                    if let Some(obj) = hidden_snap.as_object_mut() {
                        obj.insert("visible".into(), json!(false));
                    }
                    desktop_state::emit_to_window(
                        app,
                        OVERLAY_VN_GUIDE_LABEL,
                        "vn-guide-state",
                        &[hidden_snap],
                    );
                }
                let _ = win.hide();
            }
            return snap.clone();
        };
        let hud_snap = with_vn_guide_hud_scale(snap, hud_scale);
        let ignore_payload = Self::vn_guide_ignore_cursor_payload(snap, hovering);

        if let Some(win) = guide_win {
            let was_visible = win.is_visible().unwrap_or(false);
            let (ignore_changed, snap_changed, yomitan_showing) = {
                let mut inner = self.inner.lock().unwrap();
                let ignore_changed = inner.last_vn_guide_ignore.as_ref() != Some(&ignore_payload);
                let snap_changed = inner.last_vn_guide_hud_snap.as_ref() != Some(&hud_snap);
                if ignore_changed || !was_visible {
                    inner.last_vn_guide_ignore = Some(ignore_payload.clone());
                }
                if snap_changed || !was_visible {
                    inner.last_vn_guide_hud_snap = Some(hud_snap.clone());
                }
                (ignore_changed, snap_changed, inner.yomitan_showing)
            };
            // Preserve the transparent Windows surface when toggling click-through.
            if !was_visible || ignore_changed {
                let _ = window_platform::apply(&win, "ignoreCursor", &ignore_payload);
            }
            if !was_visible || bounds_changed {
                let _ = window_platform::set_physical_bounds(&win, phys_x, phys_y, phys_w, phys_h);
            }
            if !was_visible || snap_changed {
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_VN_GUIDE_LABEL,
                    "vn-guide-state",
                    std::slice::from_ref(&hud_snap),
                );
            }
            if !was_visible {
                let _ = win.show();
            }
            if !was_visible || bounds_changed || snap_changed || yomitan_showing {
                let _ = window_platform::apply(&win, "moveTop", &Value::Null);
            }
            return hud_snap;
        }

        let Ok(base_url) = self.mount_overlay_assets(app) else {
            return hud_snap;
        };
        let token = self.register_window_access(app, OVERLAY_VN_GUIDE_LABEL, "vn-guide");
        let resources_dir = self.inner.lock().unwrap().overlay_resources_dir.clone();
        let init_script = overlay_vn_guide_hud_init_script(&token, &resources_dir);
        let Ok(url) = url::Url::parse(&format!("{base_url}vn_guide_hud.html")) else {
            return hud_snap;
        };
        let overlay_data = dictionary_host::overlay_data_path(app);
        let safe_sf = if scale_factor > 0.0 { scale_factor } else { 1.0 };
        let builder = dictionary_host::apply_shared_webview_options(
            WebviewWindowBuilder::new(app, OVERLAY_VN_GUIDE_LABEL, WebviewUrl::External(url))
                .title("VN Guide")
                .transparent(true)
                .background_color(tauri::webview::Color(0, 0, 0, 0))
                .decorations(false)
                .resizable(false)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .focusable(false)
                .position(phys_x as f64 / safe_sf, phys_y as f64 / safe_sf)
                .inner_size(phys_w as f64 / safe_sf, phys_h as f64 / safe_sf)
                .visible(false)
                .initialization_script(&init_script),
        );
        if let Ok(builder) = dictionary_host::apply_profile_data_directory(builder, &overlay_data) {
            if let Ok(win) = builder.build() {
                let _ = window_platform::apply(&win, "frameless", &Value::Null);
                let _ = window_platform::apply(&win, "ignoreCursor", &ignore_payload);
                let _ = window_platform::set_physical_bounds(&win, phys_x, phys_y, phys_w, phys_h);
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_VN_GUIDE_LABEL,
                    "vn-guide-state",
                    std::slice::from_ref(&hud_snap),
                );
            }
        }
        hud_snap
    }

    // ---------- Magpie & Pointer Projection ----------

    fn project_vn_guide_pointer(
        point: &Value,
        magpie: Option<&MagpieInfo>,
        captured: bool,
        window_origin_phys: Option<(i32, i32)>,
        scale_factor: f64,
    ) -> Value {
        let Some(info) = magpie else {
            return point.clone();
        };
        let (Some(screen_x), Some(screen_y), Some((wx, wy))) = (
            point.get("screenX").and_then(Value::as_f64),
            point.get("screenY").and_then(Value::as_f64),
            window_origin_phys,
        ) else {
            return point.clone();
        };
        let (mx, my) = if captured {
            project_magpie_cursor(screen_x, screen_y, info).unwrap_or((-1.0e12, -1.0e12))
        } else {
            (screen_x, screen_y)
        };
        let safe_scale = if scale_factor.is_finite() && scale_factor > 0.0 {
            scale_factor
        } else {
            1.0
        };
        let mut projected = point.clone();
        if let Some(obj) = projected.as_object_mut() {
            obj.insert("x".into(), json!((mx - wx as f64) / safe_scale));
            obj.insert("y".into(), json!((my - wy as f64) / safe_scale));
        }
        projected
    }

    pub fn handle_window_pointer(&self, app: &AppHandle, label: &str, point: &Value) {
        if label == OVERLAY_VN_GUIDE_LABEL {
            let (forward_guide, magpie, fallback_origin) = {
                let inner = self.inner.lock().unwrap();
                let enabled = inner.running
                    && Self::capture_available(&inner)
                    && inner
                        .user_settings
                        .get("vnGuideDisplayStyle")
                        .and_then(Value::as_str)
                        == Some("text")
                    && inner
                        .user_settings
                        .get("vnGuideHoverControls")
                        .and_then(Value::as_bool)
                        == Some(true);
                (
                    enabled,
                    inner.magpie_info.clone(),
                    inner.last_vn_guide_bounds.map(|(x, y, _, _, _)| (x, y)),
                )
            };
            if forward_guide {
                let emitted = if let Some(info) = magpie.as_ref() {
                    let captured = cursor_captured(info);
                    let origin = point
                        .get("originX")
                        .and_then(Value::as_i64)
                        .zip(point.get("originY").and_then(Value::as_i64))
                        .map(|(x, y)| (x as i32, y as i32))
                        .or(fallback_origin);
                    let scale = point
                        .get("scale")
                        .and_then(Value::as_f64)
                        .filter(|s| s.is_finite() && *s > 0.0)
                        .unwrap_or(1.0);
                    Self::project_vn_guide_pointer(point, Some(info), captured, origin, scale)
                } else {
                    point.clone()
                };
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_VN_GUIDE_LABEL,
                    "vn-guide-pointer",
                    std::slice::from_ref(&emitted),
                );
            }
            return;
        }
        let forward = {
            let inner = self.inner.lock().unwrap();
            inner.running
                && Self::capture_available(&inner)
                && !inner.is_afk
                && inner.magpie_info.is_none()
        };
        if label == OVERLAY_MAIN_LABEL && forward {
            desktop_state::emit_to_window(
                app,
                OVERLAY_MAIN_LABEL,
                "text-hover-pointer",
                std::slice::from_ref(point),
            );
        }
    }

    pub fn handle_window_event_or_message(
        &self,
        app: &AppHandle,
        label: &str,
        message: u32,
        _wparam: &str,
        _lparam: &str,
        event: Option<&str>,
    ) {
        if label != OVERLAY_MAIN_LABEL {
            return;
        }
        let scaling_msg = self.inner.lock().unwrap().magpie_scaling_msg;
        if (scaling_msg != 0 && message == scaling_msg) || event == Some("native-reorder") {
            // WinEvent can reenter while restacking. Leave its callback before
            // inspecting or changing window order.
            let host = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                host.refresh_magpie_state(&app);
            });
        }
    }

    fn refresh_magpie_state(&self, app: &AppHandle) -> bool {
        let (compat_enabled, target, window_moving) = {
            let inner = self.inner.lock().unwrap();
            let compat = inner
                .user_settings
                .get("magpieCompatibility")
                .and_then(Value::as_bool)
                != Some(false);
            let moving = inner
                .last_window_state
                .as_ref()
                .and_then(|ws| ws.get("window_moving"))
                .and_then(Value::as_bool)
                == Some(true);
            (compat, inner.target_hwnd, moving)
        };
        let target_moving = window_moving
            || app
                .try_state::<crate::obs::Obs>()
                .is_some_and(|obs| obs.is_target_moving());
        let native_info = if compat_enabled {
            read_native_magpie_info().filter(|info| Some(info.source_hwnd) == target)
        } else {
            None
        };
        if let Some(obs) = app.try_state::<crate::obs::Obs>() {
            obs.set_presentation_hwnd(native_info.as_ref().map_or(0, |m| m.hwnd as usize));
        }
        if target_moving {
            let inner = self.inner.lock().unwrap();
            let same_magpie_window = inner
                .magpie_info
                .as_ref()
                .zip(native_info.as_ref())
                .is_some_and(|(old, new)| old.hwnd == new.hwnd);
            if same_magpie_window {
                // Hold Magpie geometry while moving/resizing; present_session refreshes on settle.
                return false;
            }
        }
        #[cfg(windows)]
        let (can_show_main, can_show_guide) = {
            let inner = self.inner.lock().unwrap();
            (
                Self::can_show_main_overlay(&inner),
                inner.running && Self::capture_available(&inner),
            )
        };
        #[cfg(windows)]
        let needs_display_refresh = native_info.as_ref().is_some_and(|info| {
            let inner = self.inner.lock().unwrap();
            display_for_physical_rect(info.window_bounds, &inner.displays, None).is_none()
        });
        #[cfg(windows)]
        if needs_display_refresh {
            let fresh = collect_displays(app);
            if !fresh.is_empty() {
                self.inner.lock().unwrap().displays = fresh;
            }
        }
        let (changed, display_changed, payload) = {
            let mut inner = self.inner.lock().unwrap();
            let prev_display = Self::resolve_display(&inner);
            let changed = inner.magpie_info != native_info;
            inner.magpie_info = native_info.clone();
            let next_display = Self::resolve_display(&inner);
            let display_changed = prev_display != next_display;
            if !changed && !display_changed {
                (false, false, Value::Null)
            } else {
                let payload = magpie_info_to_renderer_json(native_info.as_ref());
                if changed {
                    inner.magpie_pointer_pending = None;
                    if let Some(tx) = &inner.ws2_tx {
                        let _ = tx.send(Ws2Outbound::CoalescedMagpie(json!({
                            "type": "magpie-state-request",
                        })));
                    }
                }
                (changed, display_changed, payload)
            }
        };
        if display_changed {
            self.reposition_main_overlay(app);
            self.push_display_info(app);
        }
        #[cfg(windows)]
        if can_show_main {
            if let (Some(info), Some(win)) = (
                native_info.as_ref(),
                app.get_webview_window(OVERLAY_MAIN_LABEL),
            ) {
                if source_focused(info)
                    && win
                        .hwnd()
                        .is_ok_and(|hwnd| is_window_above(info.hwnd, hwnd.0 as isize))
                {
                    self.reconcile_main_overlay_bounds(app);
                    let _ = win.show();
                    let _ = win.set_always_on_top(true);
                    let _ = window_platform::apply(&win, "moveTop", &Value::Null);
                }
            }
        }
        #[cfg(windows)]
        if can_show_guide {
            if let (Some(info), Some(guide_win)) = (
                native_info.as_ref(),
                app.get_webview_window(OVERLAY_VN_GUIDE_LABEL),
            ) {
                if guide_win.is_visible().unwrap_or(false)
                    && source_focused(info)
                    && guide_win
                        .hwnd()
                        .is_ok_and(|hwnd| is_window_above(info.hwnd, hwnd.0 as isize))
                {
                    let _ = guide_win.set_always_on_top(true);
                    let _ = window_platform::apply(&guide_win, "moveTop", &Value::Null);
                }
            }
        }
        if !changed {
            return display_changed;
        }
        desktop_state::emit_to_window(
            app,
            OVERLAY_MAIN_LABEL,
            "overlay-websocket-data",
            &[
                json!({ "type": "ws2", "data": json!({"type":"magpie-info", "info":payload}).to_string() }),
            ],
        );
        if native_info.is_none() {
            self.inner.lock().unwrap().magpie_hovering = false;
            desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "magpie-pointer-reset", &[]);
        }
        // Switch feeds even if the old hit was already click-through.
        self.sync_window_ignore_mouse(app);
        self.sync_vn_guide_bounds(app);
        true
    }

    // ---------- Background Workers ----------

    fn spawn_ws1_worker(&self, app: AppHandle, generation: u64) {
        let host = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut backoff = 500;
            loop {
                let url = {
                    let inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != generation {
                        break;
                    }
                    inner.user_settings["weburl1"]
                        .as_str()
                        .unwrap_or("")
                        .to_owned()
                };
                if let Ok(Ok((mut socket, _))) =
                    tokio::time::timeout(Duration::from_secs(5), connect_async(&url)).await
                {
                    backoff = 500;
                    {
                        let mut inner = host.inner.lock().unwrap();
                        if !inner.running || inner.worker_gen != generation {
                            return;
                        }
                        inner.ws1_connected = true;
                    }
                    desktop_state::emit_to_window(
                        &app,
                        OVERLAY_SETTINGS_LABEL,
                        "websocket-opened",
                        &[json!("ws1")],
                    );
                    desktop_state::emit_to_window(
                        &app,
                        OVERLAY_MAIN_LABEL,
                        "overlay-websocket-state",
                        &[json!({"type":"ws1","open":true})],
                    );
                    let mut tick = tokio::time::interval(Duration::from_secs(1));
                    loop {
                        tokio::select! {
                            _ = tick.tick() => {
                                let inner = host.inner.lock().unwrap();
                                if !inner.running || inner.worker_gen != generation { return; }
                            }
                            frame = socket.next() => match frame {
                                Some(Ok(Message::Text(text))) => desktop_state::emit_to_window(&app, OVERLAY_MAIN_LABEL, "overlay-websocket-data", &[json!({"type":"ws1","data":text.as_str()})]),
                                Some(Ok(Message::Ping(data))) => { if socket.send(Message::Pong(data)).await.is_err() { break; } },
                                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                                _ => {},
                            }
                        }
                    }
                }
                {
                    let mut inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != generation {
                        return;
                    }
                    inner.ws1_connected = false;
                }
                desktop_state::emit_to_window(
                    &app,
                    OVERLAY_SETTINGS_LABEL,
                    "websocket-closed",
                    &[json!("ws1")],
                );
                desktop_state::emit_to_window(
                    &app,
                    OVERLAY_MAIN_LABEL,
                    "overlay-websocket-state",
                    &[json!({"type":"ws1","open":false})],
                );
                tokio::time::sleep(Duration::from_millis(backoff)).await;
                backoff = (backoff * 2).min(5000);
            }
        });
    }

    fn spawn_ws2_worker(&self, app: AppHandle, gen: u64) {
        let (tx, mut rx) = mpsc::unbounded_channel::<Ws2Outbound>();
        {
            self.inner.lock().unwrap().ws2_tx = Some(tx);
        }
        let host = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut backoff_ms = 500u64;
            loop {
                let (still_running, initial_url, single_port) = {
                    let inner = host.inner.lock().unwrap();
                    (
                        inner.running && inner.worker_gen == gen,
                        inner
                            .user_settings
                            .get("weburl2")
                            .and_then(Value::as_str)
                            .unwrap_or("ws://localhost:7275/ws/overlay")
                            .to_string(),
                        inner.single_port,
                    )
                };
                if !still_running {
                    break;
                }

                // Resolve URL or discover via /get_websocket_port on single_port
                let ws_url = match connect_async(&initial_url).await {
                    Ok(conn) => Ok(conn),
                    Err(first_err) => {
                        let http = OverlayHost::http_client(&app);
                        let fallback_port = http
                            .get(format!("http://127.0.0.1:{single_port}/get_websocket_port"))
                            .timeout(Duration::from_secs(2))
                            .send()
                            .await
                            .ok()
                            .filter(|r| r.status().is_success());
                        if let Some(resp) = fallback_port {
                            if let Ok(json_body) = resp.json::<Value>().await {
                                let port = json_body["port"].as_u64().unwrap_or(single_port as u64);
                                let next_url = format!("ws://127.0.0.1:{port}/ws/overlay");
                                connect_async(&next_url).await
                            } else {
                                Err(first_err)
                            }
                        } else {
                            Err(first_err)
                        }
                    }
                };

                let Ok((mut socket, _)) = ws_url else {
                    {
                        let mut inner = host.inner.lock().unwrap();
                        if !inner.running || inner.worker_gen != gen {
                            return;
                        }
                        inner.ws2_connected = false;
                        inner.capture_available = Some(false);
                    }
                    host.sync_game_visibility(&app);
                    if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
                        let _ = overlay.command(OVERLAY_MAIN_LABEL, json!({ "action": "stop" }));
                    }
                    desktop_state::emit_to_window(
                        &app,
                        OVERLAY_MAIN_LABEL,
                        "overlay-websocket-state",
                        &[json!({ "type": "ws2", "open": false })],
                    );
                    desktop_state::emit_to_window(
                        &app,
                        OVERLAY_SETTINGS_LABEL,
                        "websocket-closed",
                        &[json!("ws2")],
                    );
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(5000);
                    continue;
                };

                backoff_ms = 500;
                // Commands tied to the old focus/capture state must never replay
                // into a newly selected game. Persisted setting edits are sent below.
                while rx.try_recv().is_ok() {}
                {
                    let mut inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != gen {
                        return;
                    }
                    inner.ws2_connected = true;
                }
                desktop_state::emit_to_window(
                    &app,
                    OVERLAY_MAIN_LABEL,
                    "overlay-websocket-state",
                    &[json!({ "type": "ws2", "open": true })],
                );
                desktop_state::emit_to_window(
                    &app,
                    OVERLAY_SETTINGS_LABEL,
                    "websocket-opened",
                    &[json!("ws2")],
                );

                // Initial handshake: sync GSM-owned config + profile state
                for source in [
                    "manual_hotkey",
                    "texthooker_hotkey",
                    "gamepad_navigation",
                    "gamepad_manual_pause",
                ] {
                    let _ = socket.send(Message::Text(json!({"type":"process-pause-request","action":"resume","source":source}).to_string().into())).await;
                }
                let pending = host.inner.lock().unwrap().pending_config.clone();
                if !pending.is_empty()
                    && socket
                        .send(Message::Text(
                            json!({"type":"set-gsm-overlay-config", "settings":pending})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .is_err()
                    {
                        continue;
                    }
                let _ = socket
                    .send(Message::Text(
                        json!({ "type": "get-gsm-overlay-config" })
                            .to_string()
                            .into(),
                    ))
                    .await;
                let _ = socket
                    .send(Message::Text(
                        json!({ "type": "get-gsm-profile-state" })
                            .to_string()
                            .into(),
                    ))
                    .await;

                let mut capture =
                    Some(crate::text_intake::overlay_control::CaptureConfig::default());
                let mut refresh = tokio::time::interval(Duration::from_secs(1));
                refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        biased;
                        _ = refresh.tick() => {
                            if !host.is_running() || host.inner.lock().unwrap().worker_gen != gen { return; }
                            if app.get_webview_window(OVERLAY_MAIN_LABEL).is_some() {
                                let mut state = capture.take().unwrap_or_default();
                                let handle = app.clone();
                                if let Ok((state,updates)) = tauri::async_runtime::spawn_blocking(move || {
                                    let updates = state.refresh(&handle);
                                    (state,updates)
                                }).await {
                                    capture = Some(state);
                                    if let Ok(updates) = updates {
                                        for msg in updates { host.handle_ws2_text(&app,&msg.to_string()).await; }
                                    }
                                }
                            } else { capture = None; }
                        }
                        maybe_out = rx.recv() => {
                            let Some(first) = maybe_out else {
                                break;
                            };
                            // Coalesce bursty outbound messages cleanly
                            let mut latest_config: Option<Value> = None;
                            let mut latest_magpie: Option<Value> = None;
                            let mut directs: Vec<Value> = Vec::new();
                            let push_item = |item: Ws2Outbound, lc: &mut Option<Value>, lm: &mut Option<Value>, dr: &mut Vec<Value>| {
                                match item {
                                    Ws2Outbound::CoalescedConfig(v) => merge_config_message(lc, v),
                                    Ws2Outbound::CoalescedMagpie(v) => *lm = Some(v),
                                    Ws2Outbound::Direct(v) => dr.push(v),
                                }
                            };
                            push_item(first, &mut latest_config, &mut latest_magpie, &mut directs);
                            while let Ok(more) = rx.try_recv() {
                                push_item(more, &mut latest_config, &mut latest_magpie, &mut directs);
                            }
                            let mut send_ok = true;
                            for msg in directs.into_iter().chain(latest_config).chain(latest_magpie) {
                                if socket.send(Message::Text(msg.to_string().into())).await.is_err() {
                                    send_ok = false;
                                    break;
                                }
                            }
                            if !send_ok {
                                break;
                            }
                        }
                        frame = socket.next() => {
                            let still = {
                                let inner = host.inner.lock().unwrap();
                                inner.running && inner.worker_gen == gen
                            };
                            if !still {
                                let _ = socket.close(None).await;
                                return;
                            }
                            match frame {
                                Some(Ok(Message::Text(txt))) => {
                                    host.handle_ws2_text(&app, &txt).await;
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    let _ = socket.send(Message::Pong(p)).await;
                                }
                                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                                _ => {}
                            }
                        }
                    }
                }
                {
                    let mut inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != gen {
                        return;
                    }
                    inner.ws2_connected = false;
                    inner.capture_available = Some(false);
                }
                host.sync_game_visibility(&app);
                if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
                    let _ = overlay.command(OVERLAY_MAIN_LABEL, json!({ "action": "stop" }));
                }
                desktop_state::emit_to_window(
                    &app,
                    OVERLAY_MAIN_LABEL,
                    "overlay-websocket-state",
                    &[json!({ "type": "ws2", "open": false })],
                );
                desktop_state::emit_to_window(
                    &app,
                    OVERLAY_SETTINGS_LABEL,
                    "websocket-closed",
                    &[json!("ws2")],
                );
            }
        });
    }

    fn sync_native_context(&self, app: &AppHandle, message: &Value) {
        if let Some(config) = message.get("config") {
            let updates = {
                let mut inner = self.inner.lock().unwrap();
                // An OCR configuration can arrive after a newer Windows focus event.
                // Once tracking starts, the window session owns visibility, the HWND,
                // and the monitor the game is running on.
                if !cfg!(windows) || inner.last_window_state.is_none() {
                    inner.target_hwnd = config["target_id"].as_u64();
                    if let Some(available) = config["available"].as_bool() {
                        inner.capture_available = Some(available);
                    }
                }
                if Self::has_live_session_monitor(&inner) {
                    Map::new()
                } else {
                    [
                        "monitor_to_capture",
                        "monitor_to_capture_id",
                        "monitor_to_capture_bounds",
                    ]
                    .into_iter()
                    .filter_map(|key| {
                        config["settings"]
                            .get(key)
                            .filter(|v| inner.user_settings.get(key) != Some(*v))
                            .map(|value| (key.to_owned(), value.clone()))
                    })
                    .collect::<Map<String, Value>>()
                }
            };
            if !updates.is_empty() {
                self.apply_setting_updates(app, updates, true);
            }
            self.sync_game_visibility(app);
        }
    }

    pub(crate) fn is_running(&self) -> bool {
        self.inner.lock().unwrap().running
    }

    fn spawn_session_worker(&self, app: AppHandle, generation: u64) {
        let host = self.clone();
        let mut sessions = app.state::<crate::obs::Obs>().subscribe_game_session();
        tauri::async_runtime::spawn(async move {
            let (guide_tx, mut guide_rx) = watch::channel(None);
            let present = async {
                loop {
                    if host.inner.lock().unwrap().worker_gen != generation {
                        return;
                    }
                    let session = sessions.borrow_and_update().clone();
                    if let Some(capture) = host.present_session(&app, &session) {
                        guide_tx.send_replace(Some(capture));
                    }
                    // Reconcile overlay reconnects even when the game is idle.
                    let _ = tokio::time::timeout(Duration::from_secs(5), sessions.changed()).await;
                }
            };
            let guide = async {
                while guide_rx.changed().await.is_ok() {
                    let capture = guide_rx.borrow_and_update().clone();
                    if let Some((available, scene)) = capture {
                        host.sync_vn_guide_capture(&app, available, scene.as_deref()).await;
                    }
                }
            };
            // A guide load may await the network while visibility keeps tracking the game.
            tokio::select! { _ = present => {}, _ = guide => {} }
        });
    }

    pub(crate) fn present_session(
        &self,
        app: &AppHandle,
        session: &Value,
    ) -> Option<(bool, Option<String>)> {
        let frame = &session["window_state"];
        if !frame.is_object() {
            return None;
        }
        let available = crate::obs::desktop_overlay_available(session) && frame["data"] != "closed";
        let scene = session["scene"].as_str();
        let (window_changed, capture_changed, visibility_changed, guide_changed, guide_available) = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.running {
                return None;
            }
            let previous = inner.last_window_state.as_ref();
            let window_changed = previous != Some(frame);
            let state = frame["data"].as_str().unwrap_or("unknown");
            let prev_capture = inner.capture_available;
            let prev_guide_available = inner.vn_guide_available;
            let prev_startup_hidden = inner.startup_hidden;
            let scene_changed = inner.game_state.game.as_deref() != scene;
            let state_changed = inner.game_state.state != state;
            if !window_changed
                && !state_changed
                && !scene_changed
                && prev_capture == Some(available)
                && prev_guide_available == (inner.running && Self::capture_available(&inner))
            {
                return None;
            }
            if window_changed {
                Self::set_window_frame(&mut inner, frame);
            }
            inner.game_state.state = state.to_owned();
            inner.game_state.pid = session["target_pid"]
                .as_u64().and_then(|p| u32::try_from(p).ok());
            inner.game_state.game = scene.map(str::to_owned);
            Self::set_capture_available(&mut inner, available);
            let guide_available = inner.running && Self::capture_available(&inner);
            let guide_changed = prev_capture != inner.capture_available
                || prev_guide_available != guide_available
                || scene_changed;
            let capture_changed = guide_changed || state_changed;
            let visibility_changed =
                capture_changed || prev_startup_hidden != inner.startup_hidden;
            inner.vn_guide_available = guide_available;
            (
                window_changed,
                capture_changed,
                visibility_changed,
                guide_changed,
                guide_available,
            )
        };
        let magpie_changed = if window_changed {
            self.sync_overlay_window_motion(app, frame);
            Self::emit_ws2_data(app, &frame.to_string());
            self.refresh_magpie_state(app)
        } else {
            false
        };
        if visibility_changed || magpie_changed {
            self.sync_game_visibility(app);
        }
        if window_changed {
            self.sync_vn_guide_bounds(app);
        }
        if capture_changed {
            desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "game-state", &[frame["data"].clone()]);
        }
        guide_changed.then(|| (guide_available, scene.map(str::to_owned)))
    }
    fn window_frame_geometry(frame: &Value) -> (Value, Value, Value) {
        (
            frame["target_window_rect"].clone(),
            frame["target_client_rect"].clone(),
            frame["overlay_monitor_bounds"].clone(),
        )
    }

    #[cfg(windows)]
    fn sync_settled_game_monitor(&self, app: &AppHandle, frame: &Value) -> Option<Map<String, Value>> {
        if frame["window_moving"] == true {
            return None;
        }
        let bounds = &frame["overlay_monitor_bounds"];
        if !bounds.is_object() {
            return None;
        }
        let monitor_id = format!(
            "bounds:{}:{}:{}:{}",
            bounds["left"], bounds["top"], bounds["width"], bounds["height"]
        );
        let (already_synced, cached_index) = {
            let inner = self.inner.lock().unwrap();
            let idx = Self::display_for_bounds(&inner.displays, bounds).map(|d| d.id);
            let synced = idx.is_some()
                && inner
                    .user_settings
                    .get("monitor_to_capture")
                    .and_then(Value::as_u64)
                    == idx.map(|i| i as u64)
                && inner.user_settings.get("monitor_to_capture_bounds") == Some(bounds)
                && inner
                    .user_settings
                    .get("monitor_to_capture_id")
                    .and_then(Value::as_str)
                    == Some(monitor_id.as_str());
            (synced, idx)
        };
        if already_synced {
            self.reconcile_main_overlay_bounds(app);
            return None;
        }
        let index = cached_index.or_else(|| {
            let fresh = collect_displays(app);
            let matched = Self::display_for_bounds(&fresh, bounds).map(|d| d.id);
            if !fresh.is_empty() {
                self.inner.lock().unwrap().displays = fresh;
            }
            matched
        })?;
        let mut updates = Map::new();
        updates.insert("monitor_to_capture".into(), json!(index));
        updates.insert("monitor_to_capture_id".into(), json!(monitor_id));
        updates.insert("monitor_to_capture_bounds".into(), bounds.clone());
        self.apply_setting_updates(app, updates.clone(), true);
        let app_handle = app.clone();
        let persisted_bounds = bounds.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = crate::text_intake::overlay_control::persist_settled_game_monitor(
                &app_handle,
                index,
                &persisted_bounds,
            );
        });
        Some(updates)
    }

    #[cfg(not(windows))]
    fn sync_settled_game_monitor(&self, _app: &AppHandle, _frame: &Value) -> Option<Map<String, Value>> {
        None
    }

    fn sync_overlay_window_motion(&self, app: &AppHandle, frame: &Value) {
        let next_moving = frame["window_moving"] == true;
        let monitor_patch = if next_moving {
            None
        } else {
            self.sync_settled_game_monitor(app, frame)
        };
        let next_geom = (!next_moving).then(|| Self::window_frame_geometry(frame));
        let (moving_changed, geometry_changed) = {
            let mut inner = self.inner.lock().unwrap();
            let moving_changed = inner.last_window_moving != next_moving;
            inner.last_window_moving = next_moving;
            let geometry_changed = if let Some(geom) = next_geom {
                let changed = inner
                    .last_settled_geometry
                    .as_ref()
                    .is_some_and(|prev| prev != &geom);
                inner.last_settled_geometry = Some(geom);
                changed
            } else {
                false
            };
            (moving_changed, geometry_changed)
        };
        let Some(overlay) = app.try_state::<crate::overlay::Overlay>() else {
            return;
        };
        if moving_changed {
            let mut msg = json!({ "action": "moving", "moving": next_moving });
            if !next_moving {
                if let Some(patch) = monitor_patch {
                    msg["monitor_settings"] = Value::Object(patch);
                }
            }
            let _ = overlay.command(OVERLAY_MAIN_LABEL, msg);
        } else if !next_moving && (geometry_changed || monitor_patch.is_some()) {
            let mut msg = json!({ "action": "reproject" });
            if let Some(patch) = monitor_patch {
                msg["monitor_settings"] = Value::Object(patch);
            }
            let _ = overlay.command(OVERLAY_MAIN_LABEL, msg);
        }
    }

    fn set_window_frame(inner: &mut OverlayInner, msg: &Value) {
        inner.target_hwnd = msg["target_hwnd"].as_u64();
        inner.last_window_state = Some(msg.clone());
        inner.game_state.state = msg["data"].as_str().unwrap_or("unknown").to_owned();
        inner.game_state.fullscreen = msg["is_fullscreen"] == true;
    }

    fn present_window(&self, app: &AppHandle, raw_txt: &str, msg: &Value) {
        Self::set_window_frame(&mut self.inner.lock().unwrap(), msg);
        self.sync_overlay_window_motion(app, msg);
        Self::emit_ws2_data(app, raw_txt);
        self.refresh_magpie_state(app);
        self.sync_game_visibility(app);
        self.sync_vn_guide_bounds(app);
        desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "game-state", &[msg["data"].clone()]);
    }

    async fn present_capture(&self, app: &AppHandle, msg: &Value) {
        let state = msg
            .get("window_state")
            .and_then(Value::as_str)
            .unwrap_or("closed")
            .to_string();
        let scene = msg
            .get("scene_name")
            .and_then(Value::as_str)
            .map(str::to_string);
        let avail = msg["available"] == true && state != "closed"
            && !app.state::<crate::obs::Obs>().remote_capture_active();
        let guide_available = {
            let mut inner = self.inner.lock().unwrap();
            inner.game_state.state = state.clone();
            if scene.is_some() {
                inner.game_state.game = scene.clone();
            }
            Self::set_capture_available(&mut inner, avail);
            let guide_available = inner.running && Self::capture_available(&inner);
            inner.vn_guide_available = guide_available;
            guide_available
        };
        desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "game-state", &[json!(state)]);
        self.sync_game_visibility(app);
        self.sync_vn_guide_capture(app, guide_available, scene.as_deref()).await;
    }

    pub(crate) async fn handle_ws2_text(&self, app: &AppHandle, raw_txt: &str) {
        // The overlay socket replies to commands with bare acknowledgement frames.
        if matches!(raw_txt, "True" | "False") {
            return;
        }
        let Ok(msg) = serde_json::from_str::<Value>(raw_txt) else {
            self.publish_ws2_data(app, raw_txt, None).await;
            return;
        };
        if !msg.is_object() {
            self.publish_ws2_data(app, raw_txt, None).await;
            return;
        }
        let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
        match msg_type {
            "native-overlay-command" => {
                self.sync_native_context(app, &msg);
                let mut msg = msg.clone();
                if msg["config"].is_object() {
                    msg["config"]["obs"] = app
                        .try_state::<crate::obs::Obs>()
                        .and_then(|obs| obs.startup_config().ok())
                        .unwrap_or(Value::Null);
                }
                if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
                    if (self.inner.lock().unwrap().running
                        && app.get_webview_window(OVERLAY_MAIN_LABEL).is_some())
                        || msg["action"] == "stop"
                    {
                        if let Ok(result) = overlay.command(OVERLAY_MAIN_LABEL, msg.clone()) {
                            if msg["action"] == "configure" && msg["config"]["available"] == true {
                                app.state::<crate::text_intake::Intake>().overlay_ready(
                                    app,
                                    msg["config"]["scene"].as_str().unwrap_or(""),
                                );
                            }
                            if result["clear"] == true {
                                crate::overlay::clear(app, OVERLAY_MAIN_LABEL);
                            }
                        }
                    }
                }
            }
            "dictionary-setup" => {
                let app_clone = app.clone();
                let msg_clone = msg.clone();
                let host = self.clone();
                tauri::async_runtime::spawn(async move {
                    let resp =
                        crate::reader_service::handle_ws2_dictionary_setup(&app_clone, &msg_clone)
                            .await;
                    let tx = host.inner.lock().unwrap().ws2_tx.clone();
                    if let Some(tx) = tx {
                        let _ = tx.send(Ws2Outbound::Direct(resp));
                    }
                });
            }
            "anki-setup-yomitan" => {
                let app_clone = app.clone();
                let msg_clone = msg.clone();
                let host = self.clone();
                tauri::async_runtime::spawn(async move {
                    let resp =
                        crate::reader_service::handle_ws2_anki_setup(&app_clone, &msg_clone).await;
                    let tx = host.inner.lock().unwrap().ws2_tx.clone();
                    if let Some(tx) = tx {
                        let _ = tx.send(Ws2Outbound::Direct(resp));
                    }
                });
            }
            "window_state" => {
                if msg["desktop_projection"] != true {
                    self.present_window(app, raw_txt, &msg);
                }
            }
            "capture_status" => {
                if msg["desktop_projection"] != true {
                    self.present_capture(app, &msg).await;
                }
            }
            "gsm-overlay-config-updated" | "gsm_overlay_config" | "gsm-overlay-config" => {
                if msg["type"] == "gsm-overlay-config-updated"
                    && msg["settings"]["showRecycledIndicator"].is_boolean()
                {
                    app.state::<crate::obs::Obs>().refresh_session();
                }
                if let Some(cfg_map) = msg
                    .get("settings")
                    .or_else(|| msg.get("config"))
                    .unwrap_or(&msg)
                    .as_object()
                {
                    let changed_patch = {
                        let mut inner = self.inner.lock().unwrap();
                        // Do not let an older handshake overwrite edits awaiting an
                        // acknowledgement. Only matching authoritative values clear them.
                        let pending_before = inner.pending_config.len();
                        inner
                            .pending_config
                            .retain(|key, value| cfg_map.get(key) != Some(value));
                        let live_monitor = Self::has_live_session_monitor(&inner);
                        let cfg_map: Map<String, Value> = cfg_map
                            .iter()
                            .filter(|(key, _)| {
                                !inner.pending_config.contains_key(*key)
                                    && !(live_monitor
                                        && matches!(
                                            key.as_str(),
                                            "monitor_to_capture"
                                                | "monitor_to_capture_id"
                                                | "monitor_to_capture_bounds"
                                        ))
                            })
                            .map(|(key, value)| (key.clone(), value.clone()))
                            .collect();
                        let changed =
                            apply_gsm_owned_config_update(&mut inner.user_settings, &cfg_map);
                        if !changed.is_empty() || pending_before != inner.pending_config.len() {
                            Self::persist_user_settings_locked(&inner);
                        }
                        changed.into_iter().collect::<Map<String, Value>>()
                    };
                    if !changed_patch.is_empty() {
                        self.apply_setting_updates(app, changed_patch, true);
                    }
                }
            }
            "gsm-profile-state" | "gsm_profile_state" | "gsm-profile-state-updated" => {
                let state_val = msg.get("state").unwrap_or(&msg).clone();
                let mut inner = self.inner.lock().unwrap();
                inner.profile_state = state_val.clone();
                let swapped = apply_backend_profile_state(&mut inner.user_settings, &state_val);
                let ui_state = overlay_profile_state(&inner.user_settings, &state_val);
                if swapped {
                    Self::persist_user_settings_locked(&inner);
                    let snap = build_profile_snapshot(&inner.user_settings);
                    drop(inner);
                    // Profile switches must reconfigure native hotkeys, timers and windows too.
                    self.apply_setting_updates(app, snap, true);
                } else {
                    drop(inner);
                }
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_SETTINGS_LABEL,
                    "overlay-profile-state-updated",
                    &[ui_state],
                );
            }
            "translation-result" => {
                let translation = msg
                    .get("data")
                    .or_else(|| msg.get("translation"))
                    .or_else(|| msg.get("text"))
                    .cloned()
                    .unwrap_or_else(|| msg.clone());
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_MAIN_LABEL,
                    "translation-received",
                    &[translation],
                );
            }
            "translation-error" => {
                self.inner.lock().unwrap().translation_requested = false;
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_MAIN_LABEL,
                    "translation-error",
                    std::slice::from_ref(&msg),
                );
            }
            "magpie-state-request" => {
                self.refresh_magpie_state(app);
            }
            "open-gsm-settings" | "open_overlay_settings" | "open-overlay-settings" => {
                let tab = msg.get("tab").and_then(Value::as_str);
                let _ = self.open_settings(app, tab).await;
            }
            "shutdown-overlay" => {
                self.stop(app).await;
            }
            "anki-confirmation-closed" => {
                self.restore_after_confirmation(
                    app,
                    msg["previousForegroundHwnd"].as_str().unwrap_or(""),
                );
            }
            "restore-focus-result" => {
                if msg["success"] == true {
                    self.sync_window_ignore_mouse(app);
                }
            }
            "quick-action-result" => {}
            "live_stats_update" => {
                if msg.get("scope").and_then(Value::as_str) != Some("today")
                    && msg.get("session_active").and_then(Value::as_bool) == Some(true)
                {
                    let mut inner = self.inner.lock().unwrap();
                    let enabled = inner
                        .user_settings
                        .get("pomodoroEnabled")
                        .and_then(Value::as_bool)
                        == Some(true);
                    let auto_start = inner
                        .user_settings
                        .get("pomodoroAutoStart")
                        .and_then(Value::as_bool)
                        == Some(true);
                    if enabled && auto_start && !inner.pomodoro.started {
                        inner.pomodoro.started = true;
                        inner.pomodoro.last_tick = Some(Instant::now());
                        inner.pomodoro.enabled = true;
                        inner.pomodoro.active = true;
                        inner.pomodoro.mode = "work".into();
                        let mins = inner
                            .user_settings
                            .get("pomodoroWorkMinutes")
                            .and_then(Value::as_f64)
                            .unwrap_or(25.0)
                            .clamp(1.0, 180.0);
                        inner.pomodoro.remaining_secs = (mins * 60.0).round() as i64;
                    }
                }
                self.publish_ws2_data(app, raw_txt, Some(&msg)).await;
            }
            _ => {
                self.publish_ws2_data(app, raw_txt, Some(&msg)).await;
            }
        }
    }

    async fn publish_ws2_data(&self, app: &AppHandle, raw_txt: &str, parsed: Option<&Value>) {
        if let Some(val) = parsed {
            if crate::overlay::remote_coordinates(app, val) {
                return;
            }
            if matches!(
                val.get("type").and_then(Value::as_str),
                Some("overlay_clear" | "ocr_text_invalidated")
            ) {
                self.inner.lock().unwrap().pending_vn_guide_payload = None;
            }
            self.ensure_vn_guide_initialized(app).await;
            let (changed, snap) = {
                let mut guard = self.vn_guide.lock().await;
                if let Some(ctrl) = guard.as_mut() {
                    let ch = ctrl.observe(val);
                    (ch, Some(ctrl.snapshot()))
                } else {
                    (false, None)
                }
            };
            if changed {
                if let Some(s) = snap {
                    self.sync_vn_guide_windows(app, &s);
                    desktop_state::emit_to_window(
                        app,
                        OVERLAY_SETTINGS_LABEL,
                        "vn-guide-state",
                        &[s],
                    );
                }
            }
        }
        Self::emit_ws2_data(app, raw_txt);
    }

    fn emit_ws2_data(app: &AppHandle, raw_txt: &str) {
        desktop_state::emit_to_window(
            app,
            OVERLAY_MAIN_LABEL,
            "overlay-websocket-data",
            &[json!({ "type": "ws2", "data": raw_txt })],
        );
    }

    fn spawn_input_server_worker(&self, app: AppHandle, gen: u64) {
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        {
            self.inner.lock().unwrap().input_tx = Some(tx);
        }
        let host = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut backoff_ms = 500u64;
            loop {
                let (still, port) = {
                    let inner = host.inner.lock().unwrap();
                    (
                        inner.running && inner.worker_gen == gen,
                        resolve_gamepad_port(&inner.user_settings, Some(&app)),
                    )
                };
                if !still {
                    break;
                }
                let ws_url = format!("ws://127.0.0.1:{port}");
                let Ok((mut socket, _)) = connect_async(&ws_url).await else {
                    {
                        let mut inner = host.inner.lock().unwrap();
                        if !inner.running || inner.worker_gen != gen {
                            return;
                        }
                        inner.input_server_connected = false;
                    }
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(4000);
                    continue;
                };
                backoff_ms = 500;
                while rx.try_recv().is_ok() {}
                {
                    let mut inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != gen {
                        return;
                    }
                    inner.input_server_connected = true;
                }
                // The service uses an OS-assigned port. Renderer tokenization opens its
                // own connection and must receive this endpoint after every reconnect.
                host.broadcast_settings_update(&app, &Map::new());
                host.sync_all_hotkeys(&app);

                loop {
                    tokio::select! {
                        biased;
                        maybe_out = rx.recv() => {
                            let Some(val) = maybe_out else {
                                break;
                            };
                            if socket.send(Message::Text(val.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        frame = socket.next() => {
                            let still = {
                                let inner = host.inner.lock().unwrap();
                                inner.running && inner.worker_gen == gen
                            };
                            if !still {
                                let _ = socket.close(None).await;
                                return;
                            }
                            match frame {
                                Some(Ok(Message::Text(txt))) => {
                                    if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                                        host.handle_input_server_msg(&app, &val);
                                    }
                                }
                                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                                _ => {}
                            }
                        }
                    }
                }
                let should_reset = {
                    let mut inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != gen {
                        return;
                    }
                    inner.input_server_connected = false;
                    inner.keyboard_available = false;
                    inner.keyboard_error = Some("Input service disconnected".into());
                    inner.assigned_manual_hotkey = None;
                    should_reset_interactions_on_input_disconnect(
                        &inner.manual_hotkey_backend,
                        inner.navigation_active,
                    )
                };
                if should_reset {
                    host.reset_interactions(&app);
                }
                host.push_preload_settings(&app);
            }
        });
    }

    pub(super) fn handle_input_server_msg(&self, app: &AppHandle, msg: &Value) {
        let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
        match msg_type {
            "manual_hotkey_event" => match msg["state"].as_str() {
                Some("pressed") => self.handle_manual_hotkey(app, true),
                Some("released") => self.handle_manual_hotkey(app, false),
                _ => {}
            },
            "app_hotkey_event" => {
                if msg.get("state").and_then(Value::as_str) == Some("pressed") {
                    if let Some(id) = msg.get("id").and_then(Value::as_str) {
                        self.dispatch_app_hotkey(app, id);
                    }
                }
            }
            "keyboard_listener_status" => {
                let avail = msg
                    .get("available")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let err = msg.get("error").and_then(Value::as_str).map(str::to_string);
                let assigned = msg["assignedHotkey"].as_str().map(str::to_owned);
                let mut inner = self.inner.lock().unwrap();
                if inner.keyboard_available == avail
                    && inner.keyboard_error == err
                    && inner.assigned_manual_hotkey == assigned
                {
                    return;
                }
                inner.keyboard_available = avail;
                inner.keyboard_error = err;
                inner.assigned_manual_hotkey = assigned;
                let update = json!({
                    "manualHotkeyKeyboardAvailable": avail,
                    "manualHotkeyKeyboardError": inner.keyboard_error,
                    "manualHotkeyAssigned": inner.assigned_manual_hotkey,
                });
                drop(inner);
                // Loading all settings opens a probe socket, which itself generates input status.
                desktop_state::emit_to_window(app, OVERLAY_SETTINGS_LABEL, "settings-updated", &[update]);
            }
            "sudachi_progress" | "sudachi_status" | "sudachi_dictionary_changed" => {
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_SETTINGS_LABEL,
                    "sudachi-progress",
                    std::slice::from_ref(msg),
                );
            }
            _ => {}
        }
    }

    fn spawn_maintenance_worker(&self, app: AppHandle, gen: u64) {
        let host = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(1));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut monitor_tick = 0u8;
            loop {
                ticker.tick().await;
                let (still, afk_hide_mins, afk_already, pomo_emit) = {
                    let mut inner = host.inner.lock().unwrap();
                    if !inner.running || inner.worker_gen != gen {
                        break;
                    }
                    let afk_mins = inner
                        .user_settings
                        .get("afkTimer")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    let afk_due = afk_mins > 0.0
                        && !inner.is_afk
                        && inner.active_aux_window.is_none()
                        && !Self::interaction_active(&inner)
                        && !inner.yomitan_showing
                        && inner.last_ocr_activity.elapsed()
                            >= Duration::from_secs_f64(afk_mins * 60.0);
                    if afk_due {
                        inner.is_afk = true;
                    }

                    let work = inner.user_settings["pomodoroWorkMinutes"]
                        .as_i64()
                        .unwrap_or(25)
                        .clamp(1, 180)
                        * 60;
                    let rest = inner.user_settings["pomodoroBreakMinutes"]
                        .as_i64()
                        .unwrap_or(5)
                        .clamp(1, 180)
                        * 60;
                    let pomo_should_emit = inner.pomodoro.tick(Instant::now(), work, rest);
                    (true, afk_due, inner.is_afk, pomo_should_emit)
                };
                if !still {
                    break;
                }
                if afk_hide_mins && afk_already {
                    desktop_state::emit_to_window(
                        &app,
                        OVERLAY_MAIN_LABEL,
                        "afk-hide",
                        &[json!(true)],
                    );
                }
                if pomo_emit {
                    host.emit_pomodoro_state(&app);
                }
                host.maintain_vn_guide(&app);
                if app
                    .get_webview_window(OVERLAY_MAIN_LABEL)
                    .is_some_and(|w| w.is_visible().unwrap_or(false))
                {
                    host.reconcile_main_overlay_bounds(&app);
                }
                let focus_due = host
                    .inner
                    .lock()
                    .unwrap()
                    .manual_focus_deadline
                    .is_some_and(|at| Instant::now() >= at);
                if focus_due {
                    host.finish_manual_focus(&app);
                }
                monitor_tick = (monitor_tick + 1) % 5;
                if monitor_tick == 0 {
                    let displays = collect_displays(&app);
                    let changed = {
                        let mut inner = host.inner.lock().unwrap();
                        if displays.is_empty() || displays == inner.displays {
                            false
                        } else {
                            inner.displays = displays;
                            true
                        }
                    };
                    if changed {
                        host.reposition_main_overlay(&app);
                        host.push_display_info(&app);
                        host.push_preload_settings(&app);
                    }
                }
            }
        });
    }

    fn spawn_magpie_worker(&self, app: AppHandle, gen: u64) {
        let host = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut last_captured: Option<bool> = None;
            let mut pointer = PointerPacer::default();
            let mut recent_text = host.recent_text_until.subscribe();
            let mut next_probe = Instant::now();
            let mut cached_sig: Option<(MagpieInfo, String)> = None;
            let mut cached_magpie_above: Option<(u64, isize, bool)> = None;
            loop {
                let (still, compat, can_track, clickthrough, fast_polling) = {
                    let inner = host.inner.lock().unwrap();
                    let clickthrough = Self::clickthrough_polling_enabled(&inner);
                    (
                        inner.running && inner.worker_gen == gen,
                        inner
                            .user_settings
                            .get("magpieCompatibility")
                            .and_then(Value::as_bool)
                            != Some(false),
                        Self::routes_text_hover(&inner) && !inner.is_afk,
                        clickthrough,
                        (clickthrough && inner.lookup_polling) || Self::toggle_mouse_routing(&inner),
                    )
                };
                if !still {
                    break;
                }
                if !compat {
                    pointer = PointerPacer::default();
                    cached_sig = None;
                    cached_magpie_above = None;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    continue;
                }

                // Discovery is independent of the adaptive pointer cadence.
                let probed_now = Instant::now() >= next_probe;
                if probed_now {
                    host.refresh_magpie_state(&app);
                    next_probe = Instant::now() + Duration::from_millis(250);
                }

                let magpie_opt = host.inner.lock().unwrap().magpie_info.clone();
                let Some(magpie) = magpie_opt else {
                    last_captured = None;
                    cached_sig = None;
                    cached_magpie_above = None;
                    pointer = PointerPacer::default();
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    continue;
                };

                if !can_track
                    || !app
                        .get_webview_window(OVERLAY_MAIN_LABEL)
                        .is_some_and(|window| window.is_visible().unwrap_or(false))
                {
                    host.inner.lock().unwrap().magpie_pointer_pending = None;
                    pointer = PointerPacer::default();
                    last_captured = None;
                    cached_magpie_above = None;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }

                if let Some(sample) = sample_pointer() {
                    let captured = cursor_captured(&magpie);
                    if last_captured.is_some_and(|previous| previous != captured) {
                        last_captured = Some(captured);
                        host.inner.lock().unwrap().magpie_pointer_pending = None;
                        tokio::time::sleep(Duration::from_millis(16)).await;
                        continue;
                    }
                    last_captured = Some(captured);
                    let now = Instant::now();
                    let needs_hit = pointer.observe((sample, captured, magpie.clone()), now);
                    let waiting = host
                        .inner
                        .lock()
                        .unwrap()
                        .magpie_pointer_pending
                        .is_some_and(|(_, at)| at.elapsed() < Duration::from_millis(100));
                    if needs_hit && !waiting {
                        if let Some((mx, my)) = if captured {
                            // An out-of-source sample must clear the previous hit.
                            project_magpie_cursor(sample.x as f64, sample.y as f64, &magpie)
                                .or(Some((-1.0e12, -1.0e12)))
                        } else {
                            Some((sample.x as f64, sample.y as f64))
                        } {
                            #[cfg(windows)]
                            let overlay_hwnd = app
                                .get_webview_window(OVERLAY_MAIN_LABEL)
                                .and_then(|w| w.hwnd().ok())
                                .map(|h| h.0 as isize)
                                .unwrap_or(0);
                            #[cfg(not(windows))]
                            let overlay_hwnd = 0;
                            let magpie_above = match cached_magpie_above {
                                Some((mh, oh, above))
                                    if !probed_now && mh == magpie.hwnd && oh == overlay_hwnd =>
                                {
                                    above
                                }
                                _ => {
                                    let above = is_window_above(magpie.hwnd, overlay_hwnd);
                                    cached_magpie_above = Some((magpie.hwnd, overlay_hwnd, above));
                                    above
                                }
                            };
                            if !magpie_above {
                                let seq = {
                                    let mut inner = host.inner.lock().unwrap();
                                    inner.magpie_pointer_seq =
                                        inner.magpie_pointer_seq.saturating_add(1);
                                    inner.magpie_pointer_pending =
                                        Some((inner.magpie_pointer_seq, Instant::now()));
                                    inner.magpie_pointer_seq
                                };
                                let sig = match &cached_sig {
                                    Some((prev, s)) if prev == &magpie => s.as_str(),
                                    _ => {
                                        let s = renderer_signature(&magpie);
                                        cached_sig = Some((magpie.clone(), s));
                                        cached_sig.as_ref().unwrap().1.as_str()
                                    }
                                };
                                desktop_state::emit_to_window(
                                    &app,
                                    OVERLAY_MAIN_LABEL,
                                    "magpie-pointer",
                                    &[json!({
                                        "sequence": seq,
                                        "signature": sig,
                                        "x": mx,
                                        "y": my,
                                        "screenX": sample.x,
                                        "screenY": sample.y,
                                        "buttons": sample.buttons,
                                        "captured": captured,
                                        "shiftKey": sample.shift, "ctrlKey": sample.ctrl,
                                        "altKey": sample.alt, "metaKey": sample.meta,
                                    })],
                                );
                                pointer.published(now);
                            }
                        }
                    }
                }
                let until = *recent_text.borrow_and_update();
                let interval = pointer.interval(
                    Instant::now(),
                    fast_polling,
                    if clickthrough { until } else { None },
                );
                tokio::select! {
                    _ = tokio::time::sleep(interval) => {},
                    _ = recent_text.changed(), if clickthrough && interval == IDLE_INTERVAL => {},
                }
            }
        });
    }

    // ---------- IPC Dispatch (`handle_send` / `handle_invoke`) ----------

    pub async fn handle_send(
        &self,
        app: &AppHandle,
        label: &str,
        channel: &str,
        args: &[Value],
    ) -> bool {
        self.ensure_loaded(app);
        // A retained document can still deliver queued messages after disable.
        // Only initialization/diagnostics are meaningful without a session.
        if label == OVERLAY_MAIN_LABEL
            && !self.inner.lock().unwrap().running
            && !matches!(
                channel,
                "overlay-settings-ready"
                    | "config-received"
                    | "native-overlay-error"
                    | "reply-current-settings"
            )
        {
            return true;
        }
        let first = args.first().cloned().unwrap_or(Value::Null);

        match channel {
            "setting-changed" => {
                if let Some(key) = first.get("key").and_then(Value::as_str) {
                    let val = first.get("value").cloned().unwrap_or(Value::Null);
                    let mut map = Map::new();
                    map.insert(key.to_string(), val);
                    self.apply_setting_updates(app, map, false);
                }
                true
            }
            "save-settings" => {
                if let Some(obj) = first.as_object() {
                    self.apply_setting_updates(app, obj.clone(), false);
                }
                true
            }
            "set-platform-override" => {
                let mut map = Map::new();
                map.insert("platformOverride".into(), first);
                self.apply_setting_updates(app, map, false);
                true
            }
            "save-offset" if label == OVERLAY_OFFSET_LABEL => {
                if let Some(obj) = first.as_object() {
                    let mut map = Map::new();
                    if let Some(x) = obj.get("offsetX") {
                        map.insert("offsetX".into(), x.clone());
                    }
                    if let Some(y) = obj.get("offsetY") {
                        map.insert("offsetY".into(), y.clone());
                    }
                    self.apply_setting_updates(app, map, false);
                    desktop_state::emit_to_window(
                        app,
                        OVERLAY_SETTINGS_LABEL,
                        "update-offset-values",
                        &[Value::Object(obj.clone())],
                    );
                }
                if let Some(window) = app.get_webview_window(OVERLAY_OFFSET_LABEL) {
                    let _ = window.close();
                }
                true
            }
            "close-offset-helper" if label == OVERLAY_OFFSET_LABEL => {
                if let Some(window) = app.get_webview_window(OVERLAY_OFFSET_LABEL) {
                    let _ = window.close();
                }
                true
            }
            "pinned-changed" => {
                let pinned = first.as_bool().unwrap_or(false);
                {
                    let mut inner = self.inner.lock().unwrap();
                    inner.pinned = pinned;
                    inner.user_settings.insert("pinned".into(), json!(pinned));
                    Self::persist_user_settings_locked(&inner);
                }
                self.sync_window_ignore_mouse(app);
                true
            }
            "yomitan-event" => {
                let showing = first.as_bool().unwrap_or(false);
                if label != OVERLAY_MAIN_LABEL {
                    return true;
                }
                let (focus, dismiss, release) = {
                    let mut inner = self.inner.lock().unwrap();
                    if showing && (inner.active_aux_window.is_some()
                        || (Self::manual_mode(&inner) && !Self::interaction_active(&inner)))
                    {
                        return true;
                    }
                    let was_showing = std::mem::replace(&mut inner.yomitan_showing, showing);
                    let mode = ManualModeType::from_settings(&inner.user_settings);
                    let release = !showing && inner.manual_hotkey.popup_closed(mode);
                    inner.magpie_pointer_pending = None;
                    let focus = showing
                        && inner.user_settings["focusOverlayOnYomitanLookup"] == true
                        && Self::capture_available(&inner);
                    let dismiss = was_showing
                        && !showing
                        && !release
                        && !Self::interaction_active(&inner)
                        && !inner.resize_mode;
                    inner.lookup_focus_owned = focus;
                    (focus, dismiss, release)
                };
                let window = app.get_webview_window(OVERLAY_MAIN_LABEL);
                // Sample before changing focusability or hiding the native window.
                let restore = window.as_ref().filter(|_| dismiss).and_then(|w| self.overlay_focus_return(w));
                if release {
                    self.emit_manual_hotkey_state(app, false);
                }
                self.sync_window_ignore_mouse(app);
                self.sync_game_visibility(app);
                if let Some(window) = window {
                    if focus {
                        let _ = window_platform::apply(&window, "focus", &Value::Null);
                    } else if let Some(request) = restore {
                        self.deliver_game_input(app, request);
                    }
                    if window.is_visible().unwrap_or(false) {
                        let _ = window_platform::apply(&window, "moveTop", &Value::Null);
                    }
                }
                desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "text-hover-refresh", &[]);
                true
            }
            "text-hover-lookup-polling" => {
                if label == OVERLAY_MAIN_LABEL {
                    let mut inner = self.inner.lock().unwrap();
                    inner.lookup_polling = first == true;
                    if inner.magpie_info.is_none() {
                        drop(inner);
                        self.sync_window_ignore_mouse(app);
                    }
                }
                true
            }
            "text-hover-ignore" => {
                let ignore = first.as_bool().unwrap_or(true);
                {
                    let mut inner = self.inner.lock().unwrap();
                    if Self::linux_uses_regions(&inner) {
                        return true;
                    }
                    let preference = args.get(1).and_then(Value::as_bool).unwrap_or(true);
                    if label != OVERLAY_MAIN_LABEL
                        || !first.is_boolean()
                        || !Self::routes_text_hover(&inner)
                        || inner.magpie_info.is_some()
                        || preference != Self::text_click_through(&inner)
                    {
                        return true;
                    }
                    if inner.text_hover_ignoring == Some(ignore) {
                        return true;
                    }
                    inner.text_hover_ignoring = Some(ignore);
                }
                self.sync_window_ignore_mouse(app);
                true
            }
            "set-ignore-mouse-events" => {
                let ignore = first.as_bool().unwrap_or(true);
                {
                    let mut inner = self.inner.lock().unwrap();
                    if label != OVERLAY_MAIN_LABEL || inner.magpie_info.is_some() || Self::linux_uses_regions(&inner) {
                        return true;
                    }
                    if Self::routes_text_hover(&inner) {
                        drop(inner);
                        desktop_state::emit_to_window(
                            app,
                            OVERLAY_MAIN_LABEL,
                            "text-hover-refresh",
                            &[],
                        );
                        return true;
                    }
                    if inner.text_hover_ignoring == Some(ignore) {
                        return true;
                    }
                    inner.text_hover_ignoring = Some(ignore);
                }
                self.sync_window_ignore_mouse(app);
                true
            }
            "magpie-pointer-hit" => {
                let hit = first.get("hit").and_then(Value::as_bool).unwrap_or(false);
                let changed = {
                    let mut inner = self.inner.lock().unwrap();
                    if inner.magpie_info.is_none()
                        || inner.magpie_pointer_pending.map(|p| p.0) != first["sequence"].as_u64()
                    {
                        return true;
                    }
                    inner.magpie_pointer_pending = None;
                    // Preserve the recipient of an in-progress mouse press.
                    if sample_pointer().is_some_and(|point| point.buttons != 0) {
                        return true;
                    }
                    let c = inner.magpie_hovering != hit;
                    inner.magpie_hovering = hit;
                    c
                };
                if changed {
                    self.sync_window_ignore_mouse(app);
                }
                true
            }
            "linux-overlay-input-regions" => {
                if label != OVERLAY_MAIN_LABEL {
                    return true;
                }
                let Ok(rects) = serde_json::from_value::<Vec<[f64; 4]>>(first.clone()) else {
                    return true;
                };
                let mut inner = self.inner.lock().unwrap();
                if !Self::linux_uses_regions(&inner) {
                    return true;
                }
                inner.linux_input_regions = rects;
                drop(inner);
                self.sync_window_ignore_mouse(app);
                true
            }
            "update-window-shape" => {
                // Keep the legacy host's no-op: this rectangle describes only
                // the immediate-text box, which is 20x20 when hidden. A native
                // window region would also clip OCR, stats and dictionary popups.
                // Pointer passthrough is managed separately by mouse_policy.
                true
            }
            "text-received" => {
                self.wake_activity(app);
                if label == OVERLAY_MAIN_LABEL && carries_overlay_text(&first) {
                    let now = Instant::now();
                    let previous = self.recent_text_until.send_replace(Some(now + RECENT_TEXT_WINDOW));
                    // Renewals are picked up by the running samplers. Only an
                    // idle Windows timer needs its next tick brought forward.
                    if previous.is_none_or(|until| until <= now) {
                        #[cfg(windows)]
                        if let Some(window) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                            crate::windows_input::wake_idle_pointer(&window);
                        }
                    }
                }
                self.inner.lock().unwrap().translation_requested = false;
                if first.is_object() {
                    self.inner.lock().unwrap().last_text_payload = first.clone();
                    self.push_offset_data(app);
                }
                // Feed VN guide tracker when a text frame arrives
                self.ensure_vn_guide_initialized(app).await;
                let live_available = {
                    let inner = self.inner.lock().unwrap();
                    inner.running && Self::capture_available(&inner)
                };
                let (changed, snap) = {
                    let mut guard = self.vn_guide.lock().await;
                    if let Some(ctrl) = guard.as_mut() {
                        let mut ch = false;
                        if !ctrl.is_available() && live_available {
                            ch |= ctrl.set_available(true, None);
                        }
                        if ctrl.is_available() {
                            self.inner.lock().unwrap().pending_vn_guide_payload = None;
                            ch |= ctrl.observe(&first);
                        } else if Self::is_cacheable_vn_guide_payload(&first) {
                            // A manual/screen-cropper OCR scan can finish right as the
                            // cropper closes while the game window is still marked obscured.
                            // Replay it as soon as the guide becomes available again.
                            self.inner.lock().unwrap().pending_vn_guide_payload =
                                Some(first.clone());
                        } else if first.get("type").and_then(Value::as_str)
                            == Some("word_coordinates")
                        {
                            self.inner.lock().unwrap().pending_vn_guide_payload = None;
                        }
                        (ch, Some(ctrl.snapshot()))
                    } else {
                        (false, None)
                    }
                };
                if changed {
                    if let Some(s) = snap {
                        self.sync_vn_guide_windows(app, &s);
                        desktop_state::emit_to_window(
                            app,
                            OVERLAY_SETTINGS_LABEL,
                            "vn-guide-state",
                            &[s],
                        );
                    }
                }
                true
            }
            "window-state-changed" => {
                // The renderer acknowledges frames after processing them. A hidden WebView
                // can return an old frame after the game has already regained focus.
                let current = {
                    let inner = self.inner.lock().unwrap();
                    inner.last_window_state.as_ref().is_some_and(|frame| {
                        frame["data"] == first["state"] && frame["game"] == first["game"]
                            && frame["target_hwnd"] == first["targetHwnd"]
                    })
                };
                if current {
                    self.show_recommendations(app, &first);
                }
                true
            }
            "show" => {
                let main_allowed = Self::can_show_main_overlay(&self.inner.lock().unwrap());
                if label == OVERLAY_MAIN_LABEL {
                    if !main_allowed {
                        return true;
                    }
                    #[cfg(target_os = "linux")]
                    if self.linux_automatic_enabled() {
                        self.sync_game_visibility(app);
                        return true;
                    }
                }
                if let Some(win) = app.get_webview_window(label) {
                    if label == OVERLAY_MAIN_LABEL {
                        self.reconcile_main_overlay_bounds(app);
                    }
                    let _ = win.show();
                } else if main_allowed {
                    if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                        self.reconcile_main_overlay_bounds(app);
                        let _ = win.show();
                    }
                }
                true
            }
            "hide" => {
                if let Some(win) = app.get_webview_window(label) {
                    let restore = self.overlay_focus_return(&win);
                    let _ = win.hide();
                    if let Some(request) = restore {
                        self.deliver_game_input(app, request);
                    }
                }
                true
            }
            "app-close" => {
                if label == OVERLAY_SETTINGS_LABEL {
                    if let Some(win) = app.get_webview_window(label) {
                        let _ = win.close();
                    }
                } else {
                    self.stop(app).await;
                }
                true
            }
            "app-minimize" => {
                if let Some(win) = app.get_webview_window(label) {
                    let _ = win.minimize();
                }
                true
            }
            "overlay-settings-ready" => {
                if label == OVERLAY_MAIN_LABEL {
                    self.push_display_info(app);
                    self.push_settings_to_main(app);
                    self.emit_pomodoro_state(app);
                    self.sync_game_visibility(app);
                    self.sync_window_ignore_mouse(app);
                    let host = self.clone();
                    let attach_app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = host.attach_dictionary(&attach_app).await {
                            crate::desktop_log::error(
                                &attach_app,
                                "dictionary",
                                format!("Overlay attachment failed: {error}"),
                            );
                            desktop_state::emit_to_window(
                                &attach_app,
                                OVERLAY_SETTINGS_LABEL,
                                "dictionary-reader-error",
                                &[json!(error)],
                            );
                        }
                    });
                    let previous = self.inner.lock().unwrap().last_window_state.clone();
                    if let Some(previous) = previous {
                        self.publish_ws2_data(app, &previous.to_string(), Some(&previous))
                            .await;
                    }
                    // The window is created hidden to avoid a white flash. A
                    // ready document must also be revealed when no backend
                    // state has arrived yet (including dictionary-only use).
                    self.sync_game_visibility(app);
                    self.sync_window_ignore_mouse(app);
                } else if label == OVERLAY_OFFSET_LABEL {
                    self.push_offset_data(app);
                } else {
                    self.push_preload_settings(app);
                }
                true
            }
            "overlay-settings-painted" => {
                if let Some(win) = app.get_webview_window(OVERLAY_SETTINGS_LABEL) {
                    // is_visible waits for the UI thread, which may need the
                    // overlay lock to register shortcuts during a settings change.
                    let visible = win.is_visible().unwrap_or(true);
                    let focus = Self::consume_settings_painted_focus(
                        &mut self.inner.lock().unwrap().pending_settings_focus,
                        visible,
                    );
                    if focus {
                        let _ = desktop_state::focus_window(&win);
                    }
                } else {
                    self.inner.lock().unwrap().pending_settings_focus = false;
                }
                true
            }
            "open-settings" => {
                let tab = first
                    .as_str()
                    .or_else(|| first.get("tab").and_then(Value::as_str));
                let _ = self.open_settings(app, tab).await;
                true
            }
            "overlay-select-ocr-area" if label == OVERLAY_SETTINGS_LABEL => {
                crate::ocr_coordinator::desktop_selector::open_overlay(app);
                true
            }
            "open-offset-helper" => {
                let _ = self.open_offset_helper(app, label);
                true
            }
            "open-yomitan-settings" => {
                self.open_dictionary_settings(app, false);
                true
            }
            "open-jiten-reader-settings" => {
                self.open_dictionary_settings(app, true);
                true
            }
            "open-ai-settings" | "open-gsm-profile-settings" => {
                let tab = if channel == "open-ai-settings" {
                    "ai"
                } else {
                    "profiles"
                };
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) =
                        crate::mining_settings::open(&handle, tab.into(), String::new()).await
                    {
                        crate::desktop_log::warn(&handle, "settings", error);
                    }
                });
                true
            }
            "translate-blocks" | "action-translate" => {
                let inner = self.inner.lock().unwrap();
                let payload = Self::build_translate_request(&first, &inner.last_text_payload);
                if let Some(tx) = &inner.ws2_tx {
                    let _ = tx.send(Ws2Outbound::Direct(payload));
                }
                true
            }
            "action-scan" | "gamepad-manual-overlay-scan" => {
                if self.inner.lock().unwrap().running {
                    if let Some(overlay) = app.try_state::<crate::overlay::Overlay>() {
                        let _ = overlay.command(
                            OVERLAY_MAIN_LABEL,
                            json!({
                                "action": "scan",
                                "retries": 5,
                                "manual": true,
                                "source": "hotkey",
                            }),
                        );
                    }
                }
                true
            }
            "action-tts" => {
                if let Some(tx) = &self.inner.lock().unwrap().ws2_tx {
                    let _ = tx.send(Ws2Outbound::Direct(
                        json!({ "type": "quick-action-request", "action": "replay-audio" }),
                    ));
                }
                true
            }
            "request-live-stats-today" => {
                if let Some(tx) = &self.inner.lock().unwrap().ws2_tx {
                    let _ = tx.send(Ws2Outbound::Direct(
                        json!({ "type": "get-live-stats-today", "reason": first["reason"] }),
                    ));
                }
                true
            }
            "gsm-jiten-cancel-frame" => {
                self.jiten_cache(app).cancel_frame(label);
                true
            }
            "gamepad-request-focus" => {
                self.set_navigation(app, true);
                let can_focus = {
                    let inner = self.inner.lock().unwrap();
                    inner.navigation_active
                        && !Self::focus_neutral_manual_mode(&inner)
                        && inner.manual_focus_deadline.is_none()
                };
                if !can_focus {
                    return true;
                }
                if let Some(win) = app.get_webview_window(OVERLAY_MAIN_LABEL) {
                    let _ = win.set_focusable(true);
                    let _ = window_platform::apply(&win, "focus", &Value::Null);
                }
                true
            }
            "gamepad-release-focus" => {
                // A native reset already ended navigation and released focus.
                // A late renderer acknowledgement must not undo Alt+Tab.
                self.set_navigation(app, false);
                true
            }
            "gamepad-forward-enter" | "gamepad-forward-key" | "gamepad-forward-click" => {
                self.forward_game_input(channel, &first, |message| {
                    self.deliver_game_input(app, message)
                });
                true
            }
            "gamepad-translate" => {
                let _ = self.request_or_toggle_translation(app);
                true
            }
            "gamepad-toggle-pause" => {
                if !self.inner.lock().unwrap().navigation_active {
                    return true;
                }
                let paused = self
                    .inner
                    .lock()
                    .unwrap()
                    .pause_sources
                    .contains("gamepad_manual_pause");
                self.set_process_pause("gamepad_manual_pause", !paused);
                let paused = self
                    .inner
                    .lock()
                    .unwrap()
                    .pause_sources
                    .contains("gamepad_manual_pause");
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_MAIN_LABEL,
                    "gamepad-pause-state",
                    &[json!({"paused":paused})],
                );
                true
            }
            "gamepad-input-test-active" => {
                let active = first
                    .get("active")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                {
                    self.inner.lock().unwrap().hotkey_suppressed_for_input_test = active;
                }
                desktop_state::emit_to_window(
                    app,
                    OVERLAY_MAIN_LABEL,
                    "gamepad-input-test-active",
                    &[json!({ "active": active })],
                );
                true
            }
            "overlay-main-box-shown" => {
                self.inner.lock().unwrap().main_box_shown = true;
                true
            }
            "manual-mode-recommendation-close" | "fullscreen-mode-recommendation-close" => {
                let target = if channel.starts_with("manual") {
                    OVERLAY_REC_MANUAL_LABEL
                } else {
                    OVERLAY_REC_FS_LABEL
                };
                if let Some(win) = app.get_webview_window(target) {
                    let _ = win.close();
                }
                true
            }
            "manual-mode-recommendation-dismiss" | "fullscreen-mode-recommendation-dismiss" => {
                let game = first
                    .get("game")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let is_manual = channel.starts_with("manual");
                let key = if is_manual {
                    "dismissedManualModeGames"
                } else {
                    "dismissedFullscreenModeGames"
                };
                let target_win = if is_manual {
                    OVERLAY_REC_MANUAL_LABEL
                } else {
                    OVERLAY_REC_FS_LABEL
                };
                if !game.is_empty() {
                    let mut inner = self.inner.lock().unwrap();
                    let mut arr = inner
                        .user_settings
                        .get(key)
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    if !arr.iter().any(|v| v.as_str() == Some(game.as_str())) {
                        arr.push(json!(game));
                    }
                    inner
                        .user_settings
                        .insert(key.into(), Value::Array(arr.clone()));
                    Self::persist_user_settings_locked(&inner);
                }
                if let Some(win) = app.get_webview_window(target_win) {
                    let _ = win.close();
                }
                true
            }
            "fullscreen-mode-recommendation-open-resource" => {
                let res = first.get("resource").and_then(Value::as_str).unwrap_or("");
                let url = match res {
                    "magpie" => Some("https://github.com/Blinue/Magpie"),
                    "specialK" => Some("https://www.special-k.info/"),
                    _ => None,
                };
                if let Some(u) = url {
                    let _ = crate::native::shell_open_external(u);
                }
                true
            }
            "gamepad-block-change" | "gamepad-button" | "gamepad-connected" => {
                self.wake_activity(app);
                true
            }
            "gamepad-disconnected" => {
                self.set_navigation(app, false);
                true
            }
            "gamepad-navigation-state" => {
                self.set_navigation(app, first["active"] == true);
                true
            }
            "manual-mode-background-painted" => {
                self.finish_manual_focus(app);
                true
            }
            "manual-mode-game-click" => {
                if label == OVERLAY_MAIN_LABEL {
                    self.reset_interactions_for(app, InteractionReset::GameClick);
                }
                true
            }
            "config-received" => {
                self.inner.lock().unwrap().backend_config = first;
                true
            }
            "live-goals-availability-changed" => {
                self.inner.lock().unwrap().goals_available =
                    first["available"] == true || first == true;
                true
            }
            "overlay-text-covered" if label == OVERLAY_MAIN_LABEL => {
                if let Some(history) = args.get(1).and_then(Value::as_array) {
                    let rows: Vec<_> = history.iter().take(12).cloned().collect();
                    self.inner.lock().unwrap().coverage_history = rows.clone();
                    desktop_state::emit_to_window(app, OVERLAY_SETTINGS_LABEL, "coverage-history", &[json!(rows)]);
                }
                if let Value::Array(mut reports) = first {
                    if reports.is_empty() { return true; }
                    for report in &mut reports {
                        let Some(owner) = report.get_mut("window").and_then(Value::as_object_mut)
                        else {
                            continue;
                        };
                        if owner.contains_key("executable") {
                            continue;
                        }
                        if let Some(path) = owner
                            .get("pid")
                            .and_then(Value::as_u64)
                            .and_then(|pid| u32::try_from(pid).ok())
                            .and_then(crate::process_probe::process_executable_path)
                        {
                            owner.insert(
                                "executable".into(),
                                json!(path.file_name().map(|s| s.to_string_lossy())),
                            );
                        }
                    }
                    crate::desktop_log::emit_rust(
                        Some(app),
                        "overlay",
                        "DEBUG",
                        &format!("Overlay text covered: {}", Value::Array(reports)),
                    );
                }
                true
            }
            "native-overlay-error" => {
                crate::desktop_log::error(app, "overlay", format!("Renderer: {first}"));
                true
            }
            "reply-current-settings" => true,
            "translation-request-failed" => {
                self.inner.lock().unwrap().translation_requested = false;
                true
            }
            "resize-mode" => {
                let mut inner = self.inner.lock().unwrap();
                inner.resize_mode = first == true && Self::capture_available(&inner);
                drop(inner);
                self.sync_window_ignore_mouse(app);
                desktop_state::emit_to_window(app, OVERLAY_MAIN_LABEL, "text-hover-refresh", &[]);
                true
            }
            _ => false,
        }
    }

    pub async fn handle_invoke(
        &self,
        app: &AppHandle,
        label: &str,
        channel: &str,
        args: &[Value],
    ) -> Option<Result<Value, String>> {
        self.ensure_loaded(app);
        let first = args.first().cloned().unwrap_or(Value::Null);

        match channel {
            "hachidori-open-external" => {
                let valid_reader = self
                    .inner
                    .lock()
                    .unwrap()
                    .user_settings
                    .get("dictionaryReaderSelection")
                    .and_then(Value::as_str)
                    == Some("hachidori");
                if label != OVERLAY_MAIN_LABEL || !valid_reader {
                    return Some(Err("Hachidori links require its active overlay.".into()));
                }
                let result = normalize_external_http_url(first["url"].as_str().unwrap_or(""))
                    .and_then(|url| {
                        if first.get("active").is_some_and(|v| !v.is_boolean()) {
                            return Err("Invalid link activation.".into());
                        }
                        crate::native::shell_open_external(&url).map(|_| json!({"opened":true}))
                    });
                Some(result)
            }
            "overlay-native-command" => {
                let target_label = first
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or(OVERLAY_MAIN_LABEL);
                let message = first
                    .get("message")
                    .cloned()
                    .unwrap_or_else(|| first.clone());
                if (!self.inner.lock().unwrap().running
                    || app.get_webview_window(target_label).is_none())
                    && message["action"] != "stop"
                {
                    return Some(Err("Overlay session is disabled".into()));
                }
                self.sync_native_context(app, &message);
                let res = app
                    .state::<crate::overlay::Overlay>()
                    .command(target_label, message);
                if let Ok(ref val) = res {
                    if val["clear"] == true {
                        crate::overlay::clear(app, target_label);
                    }
                }
                Some(res)
            }
            "get-effective-platform" => {
                let settings = &self.inner.lock().unwrap().user_settings;
                Some(Ok(json!(resolve_effective_platform(settings))))
            }
            "gsm-jiten-parse" | "gsm-jiten-parse-frame" => {
                let jiten = self.jiten_cache(app);
                let (api_key, endpoint) = {
                    let s = &self.inner.lock().unwrap().user_settings;
                    (
                        first
                            .get("apiKey")
                            .or_else(|| s.get("gamepadJitenApiKey"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        first
                            .get("endpoint")
                            .and_then(Value::as_str)
                            .unwrap_or("https://api.jiten.moe/api/reader/parse")
                            .to_string(),
                    )
                };
                if let Some(texts_arr) = first.get("texts").and_then(Value::as_array) {
                    let texts: Vec<String> = texts_arr
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                    Some(jiten.parse_frame(label, &texts, &api_key, &endpoint).await)
                } else {
                    let text = first.get("text").and_then(Value::as_str).unwrap_or("");
                    Some(jiten.parse(text, &api_key, &endpoint).await)
                }
            }
            "gsm-jiten-review" => {
                let jiten = self.jiten_cache(app);
                let api_key = {
                    let s = &self.inner.lock().unwrap().user_settings;
                    first
                        .get("apiKey")
                        .or_else(|| s.get("gamepadJitenApiKey"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                };
                let endpoint = first
                    .get("endpoint")
                    .and_then(Value::as_str)
                    .unwrap_or("https://api.jiten.moe/api");
                let word_id = first.get("wordId").and_then(Value::as_i64).unwrap_or(0);
                let reading_idx = first
                    .get("readingIndex")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let rating = first.get("rating").cloned().unwrap_or(json!(3));
                let req_id = first.get("requestId").and_then(Value::as_str);
                Some(
                    jiten
                        .review_card(word_id, reading_idx, rating, &api_key, endpoint, req_id)
                        .await,
                )
            }
            "gsm-jiten-set-vocabulary-state" => {
                let jiten = self.jiten_cache(app);
                let api_key = {
                    let s = &self.inner.lock().unwrap().user_settings;
                    first
                        .get("apiKey")
                        .or_else(|| s.get("gamepadJitenApiKey"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                };
                let endpoint = first
                    .get("endpoint")
                    .and_then(Value::as_str)
                    .unwrap_or("https://api.jiten.moe/api");
                let word_id = first.get("wordId").and_then(Value::as_i64).unwrap_or(0);
                let reading_idx = first
                    .get("readingIndex")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let state = first.get("state").and_then(Value::as_str).unwrap_or("");
                let req_id = first.get("requestId").and_then(Value::as_str);
                let base = derive_jiten_api_base(endpoint);
                Some(
                    jiten
                        .set_vocabulary_state(word_id, reading_idx, state, &api_key, &base, req_id)
                        .await,
                )
            }
            "gsm-local-vocabulary-parse" => {
                let port = {
                    let inner = self.inner.lock().unwrap();
                    resolve_gamepad_port(&inner.user_settings, Some(app))
                };
                let ws_url = format!("ws://127.0.0.1:{port}");
                Some(local_vocabulary_ws_request(&ws_url, first).await)
            }
            "vn-guide-state" => {
                self.ensure_vn_guide_initialized(app).await;
                let snap = {
                    let mut guard = self.vn_guide.lock().await;
                    let settings = self.inner.lock().unwrap().user_settings.clone();
                    let ctrl = guard.as_mut().unwrap();
                    ctrl.configure(&settings, false).await;
                    self.reconcile_vn_guide_ctrl_available(ctrl, None);
                    ctrl.snapshot()
                };
                let hud_snap = self.sync_vn_guide_windows(app, &snap);
                Some(Ok(if label == OVERLAY_VN_GUIDE_LABEL {
                    hud_snap
                } else {
                    snap
                }))
            }
            "vn-guide-command" => {
                let action = first.get("action").and_then(Value::as_str).unwrap_or("");
                if label == OVERLAY_VN_GUIDE_LABEL
                    && (!matches!(
                        action,
                        "next" | "back" | "hide" | "drag-move" | "drag-end" | "hover-controls"
                    ) || !self.inner.lock().unwrap().vn_guide_available)
                {
                    return Some(Ok(Value::Null));
                }
                let val = first.get("value");
                if action == "hover-controls" {
                    self.handle_vn_guide_hover(
                        app,
                        val.and_then(Value::as_bool).unwrap_or(false),
                    );
                    return Some(Ok(Value::Null));
                }
                if matches!(action, "drag-move" | "drag-end") {
                    return Some(Ok(self.handle_vn_guide_drag(app, action, val).await));
                }
                Some(self.vn_guide_command(app, action, val).await)
            }
            "vn-guide-catalogue" => Some(Ok(self.vn_guide_catalogue(app, &first).await)),
            "overlay-get-active-goals" => {
                let single_port = self.inner.lock().unwrap().single_port;
                let http = Self::http_client(app);
                let url = format!("http://127.0.0.1:{single_port}/api/goals/active");
                let res = async move {
                    let resp = http
                        .get(&url)
                        .timeout(Duration::from_secs(5))
                        .send()
                        .await
                        .map_err(|e| format!("Failed reaching GSM goals API: {e}"))?;
                    if !resp.status().is_success() {
                        return Err(format!(
                            "Goals API returned HTTP {}",
                            resp.status().as_u16()
                        ));
                    }
                    resp.json::<Value>()
                        .await
                        .map_err(|e| format!("Invalid goals JSON: {e}"))
                }
                .await;
                Some(res)
            }
            "overlay-meiki-model" => Some(
                crate::ocr_coordinator::meiki::invoke(
                    app,
                    if first["model"].is_null() {
                        json!({})
                    } else {
                        first
                    },
                )
                .await,
            ),
            "overlay-vita-model" => Some(
                crate::ocr_coordinator::vocr::invoke(
                    app,
                    if first["model"].is_null() {
                        json!({})
                    } else {
                        first
                    },
                )
                .await,
            ),
            "sudachi-setup" => {
                let port = {
                    let inner = self.inner.lock().unwrap();
                    resolve_gamepad_port(&inner.user_settings, Some(app))
                };
                let ws_url = format!("ws://127.0.0.1:{port}");
                let action = first["action"].as_str();
                if action == Some("auto-install") {
                    // Smoke profiles test explicit setup and must stay offline.
                    let result = if std::env::var_os("GSM_SMOKE_TEST").is_some() {
                        Ok(json!({"state":"setup_required"}))
                    } else {
                        crate::sudachi_setup::request(&ws_url, true, None, None).await
                    };
                    if matches!(&result, Ok(reply) if reply["state"] == "ready") {
                        if let Some(readings) = app.try_state::<crate::reading_index::ReadingIndex>() {
                            readings.schedule_backfill();
                        }
                    }
                    return Some(result);
                }
                let prepare = action == Some("install") || first["prepare"] == true;
                let dict = first
                    .get("dictionary")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let result = crate::sudachi_setup::request(&ws_url, prepare, dict.as_deref(), None).await;
                if prepare && matches!(&result, Ok(reply) if reply["state"] == "ready") {
                    if let Some(readings) = app.try_state::<crate::reading_index::ReadingIndex>() {
                        readings.schedule_backfill();
                    }
                }
                Some(result)
            }
            "quick-action" => {
                let action = first
                    .as_str()
                    .or_else(|| first.get("action").and_then(Value::as_str))
                    .unwrap_or("state");
                if action == "translation" {
                    return Some(
                        self.request_or_toggle_translation(app)
                            .map(|_| json!({"success":true})),
                    );
                }
                let single_port = self.inner.lock().unwrap().single_port;
                let ws_url = format!("ws://127.0.0.1:{single_port}/ws/overlay");
                let res = quick_action_ws(&ws_url, action).await;
                Some(res)
            }
            _ => None,
        }
    }
}

async fn quick_action_ws(ws_url: &str, action: &str) -> Result<Value, String> {
    let req_id = format!("qa-{}", now_ms());
    let (mut socket, _) = connect_async(ws_url)
        .await
        .map_err(|e| format!("GSM overlay backend offline: {e}"))?;
    socket
        .send(Message::Text(
            json!({
                "type": "quick-action-request",
                "request_id": req_id,
                "action": action,
            })
            .to_string()
            .into(),
        ))
        .await
        .map_err(|e| e.to_string())?;
    let res = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(frame) = socket.next().await {
            if let Ok(Message::Text(txt)) = frame {
                if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                    if val.get("type").and_then(Value::as_str) == Some("quick-action-result")
                        && val.get("request_id").and_then(Value::as_str) == Some(req_id.as_str())
                    {
                        return Ok(val);
                    }
                }
            }
        }
        Err("Backend websocket closed before quick-action reply".into())
    })
    .await;
    res.map_err(|_| "Quick action request timed out".to_string())?
}

fn with_vn_guide_hud_scale(snap: &Value, scale: f64) -> Value {
    let mut out = snap.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("hudScale".into(), json!(scale));
    }
    out
}

fn vn_guide_hidden_for_window_move(last_window_state: Option<&Value>, snap: &Value) -> bool {
    let follow_window = snap.get("followWindow").and_then(Value::as_bool) != Some(false);
    follow_window
        && last_window_state
            .and_then(|ws| ws.get("window_moving"))
            .and_then(Value::as_bool)
            == Some(true)
}

fn vn_guide_hidden_for_occlusion(
    last_window_state: Option<&Value>,
    hide_covered: bool,
    dragging: bool,
    phys_x: i32,
    phys_y: i32,
    phys_w: u32,
    phys_h: u32,
    self_hwnd: Option<u64>,
) -> bool {
    if !hide_covered || dragging || phys_w == 0 || phys_h == 0 {
        return false;
    }
    let Some(occluders) = last_window_state
        .and_then(|ws| ws.get("occlusion_rects"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    let left = phys_x as f64;
    let top = phys_y as f64;
    let right = left + phys_w as f64;
    let bottom = top + phys_h as f64;
    occluders.iter().any(|rect| {
        if self_hwnd.is_some() && rect.get("hwnd").and_then(Value::as_u64) == self_hwnd {
            return false;
        }
        let Some(cover) = parse_window_state_rect(rect) else {
            return false;
        };
        left < cover.right && right > cover.left && top < cover.bottom && bottom > cover.top
    })
}

fn parse_window_state_rect(val: &Value) -> Option<EdgeRect> {
    let left = val.get("left")?.as_f64()?;
    let top = val.get("top")?.as_f64()?;
    let right = val
        .get("right")
        .and_then(Value::as_f64)
        .or_else(|| val.get("width").and_then(Value::as_f64).map(|w| left + w))?;
    let bottom = val
        .get("bottom")
        .and_then(Value::as_f64)
        .or_else(|| val.get("height").and_then(Value::as_f64).map(|h| top + h))?;
    if !left.is_finite()
        || !top.is_finite()
        || !right.is_finite()
        || !bottom.is_finite()
        || right - left < 1.0
        || bottom - top < 1.0
    {
        return None;
    }
    Some(EdgeRect {
        left,
        top,
        right,
        bottom,
    })
}

fn game_content_rect_from_window_state(
    window_state: &Value,
    magpie_info: Option<&MagpieInfo>,
) -> Option<EdgeRect> {
    let mut rect = if let Some(client) = window_state
        .get("target_client_rect")
        .and_then(parse_window_state_rect)
    {
        client
    } else {
        let win = window_state
            .get("target_window_rect")
            .and_then(parse_window_state_rect)?;
        let title_bar_inset = (win.height() * 0.06).clamp(30.0, 52.0);
        let top = (win.top + title_bar_inset).min(win.bottom - 1.0);
        EdgeRect {
            left: win.left,
            top,
            right: win.right,
            bottom: win.bottom,
        }
    };

    if let Some(magpie) = magpie_info {
        let src = magpie.source_window_bounds;
        let dst = magpie.window_bounds;
        let overlaps = rect.right > src.left
            && rect.left < src.right
            && rect.bottom > src.top
            && rect.top < src.bottom;
        if overlaps
            && src.width() > 0.0
            && src.height() > 0.0
            && dst.width() > 0.0
            && dst.height() > 0.0
        {
            let sx = dst.width() / src.width();
            let sy = dst.height() / src.height();
            rect = EdgeRect {
                left: dst.left + (rect.left - src.left) * sx,
                top: dst.top + (rect.top - src.top) * sy,
                right: dst.left + (rect.right - src.left) * sx,
                bottom: dst.top + (rect.bottom - src.top) * sy,
            };
        }
    }
    Some(rect)
}

fn display_for_physical_rect<'a>(
    rect: EdgeRect,
    displays: &'a [DisplayInfo],
    fallback: Option<&'a DisplayInfo>,
) -> Option<&'a DisplayInfo> {
    displays
        .iter()
        .filter_map(|d| {
            let b = &d.physical_bounds;
            let iw = (rect.right.min(b.x + b.width) - rect.left.max(b.x)).max(0.0);
            let ih = (rect.bottom.min(b.y + b.height) - rect.top.max(b.y)).max(0.0);
            let area = iw * ih;
            (area > 0.0).then_some((d, area))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(d, _)| d)
        .or(fallback)
}

/// Resolve the physical target area `(x, y, width, height, scale_factor)` for VN Guide placement.
fn resolve_vn_guide_target_area(
    displays: &[DisplayInfo],
    resolved_display: Option<&DisplayInfo>,
    last_window_state: Option<&Value>,
    magpie_info: Option<&MagpieInfo>,
    snap: &Value,
) -> (f64, f64, f64, f64, f64) {
    let follow_window = snap.get("followWindow").and_then(Value::as_bool) != Some(false);
    let mut target_phys: Option<(f64, f64, f64, f64, f64)> = None;

    if follow_window {
        if let Some(ws) = last_window_state {
            let is_fullscreen = ws.get("is_fullscreen").and_then(Value::as_bool) == Some(true);
            if let Some(rect) = game_content_rect_from_window_state(ws, magpie_info) {
                if let Some(disp) = display_for_physical_rect(rect, displays, resolved_display) {
                    let clamp = if is_fullscreen || magpie_info.is_some() {
                        &disp.physical_bounds
                    } else {
                        &disp.physical_work_area
                    };
                    let vis_left = rect.left.max(clamp.x);
                    let vis_top = rect.top.max(clamp.y);
                    let vis_right = rect.right.min(clamp.x + clamp.width);
                    let vis_bottom = rect.bottom.min(clamp.y + clamp.height);
                    let vis_w = vis_right - vis_left;
                    let vis_h = vis_bottom - vis_top;
                    if vis_w >= 180.0 && vis_h >= 100.0 {
                        let scale_factor = if disp.scale_factor > 0.0 {
                            disp.scale_factor
                        } else {
                            1.0
                        };
                        target_phys = Some((vis_left, vis_top, vis_w, vis_h, scale_factor));
                    }
                } else {
                    target_phys = Some((rect.left, rect.top, rect.width(), rect.height(), 1.0));
                }
            }
        }
    }

    target_phys.unwrap_or_else(|| {
        resolved_display
            .map(|d| {
                let sf = if d.scale_factor > 0.0 {
                    d.scale_factor
                } else {
                    1.0
                };
                (
                    d.physical_work_area.x,
                    d.physical_work_area.y,
                    d.physical_work_area.width,
                    d.physical_work_area.height,
                    sf,
                )
            })
            .unwrap_or((0.0, 0.0, 1280.0, 720.0, 1.0))
    })
}

/// Resolve physical screen position/size, monitor scale factor, and HUD UI scale for VN Guide.
fn resolve_vn_guide_physical_placement(
    displays: &[DisplayInfo],
    resolved_display: Option<&DisplayInfo>,
    last_window_state: Option<&Value>,
    magpie_info: Option<&MagpieInfo>,
    snap: &Value,
) -> (i32, i32, u32, u32, f64, f64) {
    let (area_px, area_py, area_pw, area_ph, scale_factor) = resolve_vn_guide_target_area(
        displays,
        resolved_display,
        last_window_state,
        magpie_info,
        snap,
    );

    let area_w_log = (area_pw / scale_factor).round().max(1.0) as i32;
    let area_h_log = (area_ph / scale_factor).round().max(1.0) as i32;
    let layout = compute_vn_guide_hud_layout(0, 0, area_w_log, area_h_log, snap);
    let phys_x = (area_px + layout.x as f64 * scale_factor).round() as i32;
    let phys_y = (area_py + layout.y as f64 * scale_factor).round() as i32;
    let phys_w = (layout.width as f64 * scale_factor).round().max(1.0) as u32;
    let phys_h = (layout.height as f64 * scale_factor).round().max(1.0) as u32;
    (phys_x, phys_y, phys_w, phys_h, scale_factor, layout.scale)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reader_switch_uses_the_active_profile_before_the_settings_write_finishes() {
        let active = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let host = OverlayHost::default();
        let selected =
            |path: &std::path::Path| dictionary_host::reader_selection_for(path, Some(&host));
        for dir in [&active, &other] {
            std::fs::write(
                dir.path().join("settings.json"),
                r#"{"dictionaryReaderSelection":"owotan"}"#,
            )
            .unwrap();
        }
        assert_eq!(selected(active.path()), "owotan");
        for reader in ["hachidori", "yomitan"] {
            {
                let mut inner = host.inner.lock().unwrap();
                inner.overlay_data_dir = active.path().to_owned();
                inner
                    .user_settings
                    .insert("dictionaryReaderSelection".into(), json!(reader));
            }
            assert_eq!(selected(active.path()), reader);
            assert_eq!(selected(other.path()), "owotan");
        }
        assert_eq!(
            dictionary_host::reader_selection_for(active.path(), None),
            "owotan"
        );
    }

    fn game_input_host() -> (OverlayHost, mpsc::UnboundedReceiver<Ws2Outbound>) {
        let host = OverlayHost::default();
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let mut inner = host.inner.lock().unwrap();
            inner
                .user_settings
                .insert("gamepadEnabled".into(), json!(true));
            inner.game_state.state = "active".into();
            inner.game_state.pid = Some(99);
            inner.target_hwnd = Some(42);
            inner.capture_available = Some(true);
            inner.ws2_connected = true;
            inner.ws2_tx = Some(tx);
        }
        (host, rx)
    }

    #[test]
    fn polling_window_accepts_display_text_and_ignores_empty_or_control_frames() {
        for frame in [
            json!("猫"), json!({"sentence":"犬"}), json!(0), json!(false),
            json!({"type":"word_coordinates","supplemental":true,"data":[{"text":"鳥"}]}),
        ] {
            assert!(carries_overlay_text(&frame));
        }
        for frame in [
            json!("  "), json!({"type":"overlay_clear"}), Value::Null,
            json!({"type":"word_coordinates","data":[]}),
        ] {
            assert!(!carries_overlay_text(&frame));
        }
    }

    #[test]
    fn automatic_overlay_reveals_on_first_showable_capture_without_text() {
        let mut inner = OverlayInner::default();
        inner
            .user_settings
            .insert("platformOverride".into(), json!("win32"));
        inner.startup_hidden = true;
        for (state, available) in [("closed", false), ("obscured", true)] {
            inner.game_state.state = state.into();
            OverlayHost::set_capture_available(&mut inner, available);
            assert!(inner.startup_hidden);
        }
        inner.game_state.state = "active".into();
        inner.user_settings.insert("manualMode".into(), json!(true));
        OverlayHost::set_capture_available(&mut inner, true);
        assert!(inner.startup_hidden);
        inner
            .user_settings
            .insert("manualMode".into(), json!(false));
        OverlayHost::set_capture_available(&mut inner, true);
        assert!(!inner.startup_hidden);
    }

    fn send_test_input(host: &OverlayHost, message: Value) {
        host.inner
            .lock()
            .unwrap()
            .ws2_tx
            .as_ref()
            .unwrap()
            .send(Ws2Outbound::Direct(message))
            .unwrap();
    }

    #[test]
    fn forwarded_game_input_works_outside_navigation_and_after_navigation_exit() {
        let (host, mut rx) = game_input_host();
        for navigation_active in [false, true, false] {
            host.inner.lock().unwrap().navigation_active = navigation_active;
            for state in ["active", "background"] {
                host.inner.lock().unwrap().game_state.state = state.into();
                for (channel, first, expected_key) in [
                    ("gamepad-forward-enter", Value::Null, json!("enter")),
                    ("gamepad-forward-key", json!("enter"), json!("enter")),
                    ("gamepad-forward-key", json!("space"), json!("space")),
                    ("gamepad-forward-key", json!("ctrl"), json!("ctrl")),
                    ("gamepad-forward-key", json!("escape"), json!("escape")),
                    ("gamepad-forward-click", Value::Null, Value::Null),
                ] {
                    host.forward_game_input(channel, &first, |m| send_test_input(&host, m));
                    let Ws2Outbound::Direct(message) = rx.try_recv().unwrap_or_else(|error| {
                        panic!("{channel} was not forwarded with navigation={navigation_active}, state={state}: {error}")
                    }) else {
                        panic!("Game input must be sent immediately");
                    };
                    assert_eq!(
                        message,
                        json!({
                            "type": if channel == "gamepad-forward-click" { "send-click-request" } else { "send-key-request" },
                            "key": expected_key, "source": "gamepad", "activateWindow": true,
                            "targetPid": 99, "expected_target_hwnd": 42,
                        })
                    );
                    assert!(
                        rx.try_recv().is_err(),
                        "Each press must forward exactly once"
                    );
                }
            }
        }
    }

    #[test]
    fn forwarded_game_input_keeps_capture_settings_and_input_test_guards() {
        for navigation_active in [false, true] {
            for blocked in [
                "disabled",
                "unavailable",
                "input-test",
                "disconnected",
                "minimized",
                "missing",
            ] {
                let (host, mut rx) = game_input_host();
                {
                    let mut inner = host.inner.lock().unwrap();
                    inner.navigation_active = navigation_active;
                    match blocked {
                        "disabled" => {
                            inner
                                .user_settings
                                .insert("gamepadEnabled".into(), json!(false));
                        }
                        "unavailable" => inner.capture_available = Some(false),
                        "input-test" => inner.hotkey_suppressed_for_input_test = true,
                        "disconnected" => inner.ws2_connected = false,
                        state => inner.game_state.state = state.into(),
                    }
                }
                for (channel, first) in [
                    ("gamepad-forward-enter", Value::Null),
                    ("gamepad-forward-key", json!("space")),
                    ("gamepad-forward-click", Value::Null),
                ] {
                    host.forward_game_input(channel, &first, |m| send_test_input(&host, m));
                    assert!(
                        rx.try_recv().is_err(),
                        "Forwarded {channel} while {blocked}"
                    );
                }
            }
        }
    }

    #[test]
    fn forwarded_game_input_rejects_unsupported_keys() {
        let (host, mut rx) = game_input_host();
        for navigation_active in [false, true] {
            host.inner.lock().unwrap().navigation_active = navigation_active;
            for key in [Value::Null, json!(""), json!("a"), json!("F4"), json!(13)] {
                host.forward_game_input("gamepad-forward-key", &key, |m| send_test_input(&host, m));
                assert!(rx.try_recv().is_err());
            }
        }
    }

    #[test]
    fn gamepad_activation_reveals_without_the_manual_hotkey() {
        let mut inner = OverlayInner::default();
        assert!(!OverlayHost::interaction_active(&inner));
        assert_eq!(OverlayHost::reveal_transition(&mut inner), None);
        inner.navigation_active = true;
        assert!(OverlayHost::interaction_active(&inner));
        inner.game_state.state = "active".into();
        inner.capture_available = Some(true);
        inner.text_hover_ignoring = Some(true);
        assert_eq!(
            OverlayHost::mouse_policy(&inner),
            (false, true),
            "Navigation owns input before the renderer replies"
        );
        assert_eq!(OverlayHost::reveal_transition(&mut inner), Some(true));
        assert_eq!(
            OverlayHost::reveal_transition(&mut inner),
            None,
            "Focus and state events must not repeat reveal/scan"
        );
        inner
            .manual_hotkey
            .signal(ManualModeType::Hold, true, false);
        inner
            .manual_hotkey
            .signal(ManualModeType::Hold, false, false);
        assert!(
            OverlayHost::interaction_active(&inner),
            "Releasing the hotkey must preserve controller navigation"
        );
        assert_eq!(OverlayHost::reveal_transition(&mut inner), None);
        inner.navigation_active = false;
        assert!(!OverlayHost::interaction_active(&inner));
        assert_eq!(OverlayHost::reveal_transition(&mut inner), Some(false));
        assert_eq!(OverlayHost::reveal_transition(&mut inner), None);
    }

    #[test]
    fn pomodoro_uses_elapsed_time_and_keeps_pause_time_out_of_countdown() {
        let now = Instant::now();
        let mut timer = PomodoroState {
            enabled: true,
            active: true,
            started: true,
            mode: "work".into(),
            remaining_secs: 4,
            last_tick: Some(now),
        };
        assert!(timer.tick(now + Duration::from_secs(6), 60, 30));
        assert_eq!(timer.mode, "break");
        assert_eq!(timer.remaining_secs, 28);
        timer.active = false;
        assert!(!timer.tick(now + Duration::from_secs(70), 60, 30));
        timer.active = true;
        assert!(!timer.tick(now + Duration::from_secs(90), 60, 30));
        timer.tick(now + Duration::from_secs(91), 60, 30);
        assert_eq!(timer.remaining_secs, 27);
    }
    use std::time::Instant;

    #[test]
    fn config_burst_preserves_fields_and_last_value() {
        let mut pending = None;
        merge_config_message(
            &mut pending,
            json!({"settings":{"engine_v2":"oneocr", "periodic_interval":2}}),
        );
        merge_config_message(
            &mut pending,
            json!({"settings":{"periodic_interval":0.7,"base_scale":0.75}}),
        );
        assert_eq!(
            pending.unwrap(),
            json!({"type":"set-gsm-overlay-config","settings":{
            "engine_v2":"oneocr","periodic_interval":0.7,"base_scale":0.75}})
        );
    }

    #[test]
    fn pointer_ownership_obeys_capture_and_manual_activation() {
        let mut inner = OverlayInner::default();
        inner
            .user_settings
            .insert("platformOverride".into(), json!("win32"));
        inner.user_settings.insert("manualMode".into(), json!(false));
        inner.game_state.state = "active".into();
        inner.capture_available = Some(true);
        inner.text_hover_ignoring = Some(false);
        assert!(OverlayHost::routes_text_hover(&inner));
        assert!(!OverlayHost::mouse_policy(&inner).0);
        inner.user_settings.insert("manualMode".into(), json!(true));
        assert!(!OverlayHost::routes_text_hover(&inner));
        assert!(OverlayHost::mouse_policy(&inner).0);
        // Inactive manual mode and mouseleave both leave this value set.
        inner.text_hover_ignoring = Some(true);
        inner
            .manual_hotkey
            .signal(ManualModeType::Hold, true, false);
        assert!(!OverlayHost::mouse_policy(&inner).0);
        inner.capture_available = Some(false);
        inner.yomitan_showing = true;
        assert_eq!(OverlayHost::mouse_policy(&inner), (true, false));
    }

    #[test]
    fn manual_focus_tracks_the_foreground_even_when_the_game_stays_in_background() {
        let mut inner = manual_session("toggle");
        let (game, overlay, other, magpie) = (11, 22, 33, 44);
        inner.target_hwnd = Some(game);
        inner.game_state.state = "background".into();
        inner.magpie_info = Some(MagpieInfo {
            hwnd: magpie,
            ..Default::default()
        });
        let left = |from, to| OverlayHost::left_manual_overlay(&inner, from, to, overlay);
        assert!(!left(game, overlay));
        assert!(!left(overlay, overlay));
        assert!(!left(overlay, 0));
        assert!(!left(game, magpie));
        assert!(!left(magpie, game));
        assert!(!left(other, game));
        assert!(left(magpie, other));
        assert!(left(game, other));
        assert!(left(overlay, other));
        assert!(left(other, 55));
        assert!(left(overlay, game));
        inner.navigation_active = true;
        assert!(!OverlayHost::left_manual_overlay(
            &inner, overlay, game, overlay
        ));
        inner.target_hwnd = None;
        inner.manual_hotkey.activation_window = game;
        assert!(OverlayHost::left_manual_overlay(
            &inner, game, other, overlay
        ));
        assert!(!OverlayHost::left_manual_overlay(
            &inner, game, overlay, overlay
        ));
    }

    fn manual_session(mode: &str) -> OverlayInner {
        let mut inner = OverlayInner::default();
        inner
            .user_settings
            .insert("platformOverride".into(), json!("win32"));
        inner.user_settings.insert("manualMode".into(), json!(true));
        inner
            .user_settings
            .insert("manualModeType".into(), json!(mode));
        inner.game_state.state = "active".into();
        inner.capture_available = Some(true);
        assert_eq!(
            OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
            Some(ManualHotkeyAction::SetActive(true))
        );
        assert_eq!(OverlayHost::reveal_transition(&mut inner), Some(true));
        inner
    }

    #[test]
    fn losing_focus_cancels_pending_focus_and_lookups_until_a_fresh_press() {
        for mode in ["hold", "hybrid", "toggle"] {
            let mut inner = manual_session(mode);
            inner.game_state.state = "obscured".into();
            inner.yomitan_showing = true;
            inner.lookup_focus_owned = true;
            inner.manual_focus_deadline = Some(Instant::now());
            inner.text_hover_ignoring = Some(false);
            inner.magpie_pointer_pending = Some((1, Instant::now()));
            assert!(OverlayHost::capture_available(&inner));
            assert_eq!(
                OverlayHost::clear_interactions(&mut inner, InteractionReset::FocusLost),
                Some(true)
            );
            assert!(!OverlayHost::capture_available(&inner));
            assert!(
                !inner.interaction_revealed && !inner.yomitan_showing && !inner.lookup_focus_owned
            );
            assert!(
                inner.manual_focus_deadline.is_none() && inner.magpie_pointer_pending.is_none()
            );
            inner.game_state.state = "active".into();
            assert_eq!(OverlayHost::mouse_policy(&inner), (true, false));
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                None
            );
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, false, || unreachable!()),
                None
            );
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                Some(ManualHotkeyAction::SetActive(true))
            );
        }
    }

    #[test]
    fn toggle_passes_game_clicks_through_and_preserves_dictionary_and_control_clicks() {
        for neutral in [false, true] {
            let mut inner = manual_session("toggle");
            OverlayHost::manual_hotkey_signal(&mut inner, false, || unreachable!());
            inner.user_settings.insert(
                "manualModeInactiveBehavior".into(),
                json!("disable-interaction"),
            );
            inner.user_settings.insert(
                "manualModeDisableInteractionFocusOverlay".into(),
                json!(!neutral),
            );
            inner
                .user_settings
                .insert("textHoverClickThrough".into(), json!(true));
            assert!(!OverlayHost::text_click_through(&inner));
            inner.pinned = true;
            inner.text_hover_ignoring = Some(true);
            assert_eq!(OverlayHost::mouse_policy(&inner), (true, !neutral));
            inner.yomitan_showing = true;
            inner.text_hover_ignoring = Some(false);
            assert_eq!(OverlayHost::mouse_policy(&inner), (false, true));
            assert_eq!(
                OverlayHost::clear_interactions(&mut inner, InteractionReset::GameClick),
                None
            );
            inner.text_hover_ignoring = Some(true);
            assert_eq!(OverlayHost::mouse_policy(&inner), (true, !neutral));
            assert_eq!(
                OverlayHost::clear_interactions(&mut inner, InteractionReset::GameClick),
                Some(true)
            );
            assert_eq!(
                OverlayHost::clear_interactions(&mut inner, InteractionReset::FocusLost),
                None
            );
            assert_eq!(OverlayHost::mouse_policy(&inner), (true, false));
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                Some(ManualHotkeyAction::SetActive(true))
            );
        }
    }

    #[test]
    fn toggle_uses_the_projected_hit_and_never_interrupts_resize_or_navigation() {
        let mut inner = manual_session("toggle");
        inner.magpie_info = Some(MagpieInfo::default());
        inner.text_hover_ignoring = Some(false);
        assert!(OverlayHost::mouse_policy(&inner).0);
        inner.magpie_hovering = true;
        assert!(!OverlayHost::mouse_policy(&inner).0);
        inner.magpie_hovering = false;
        inner.resize_mode = true;
        assert_eq!(
            OverlayHost::clear_interactions(&mut inner, InteractionReset::GameClick),
            None
        );
        inner.resize_mode = false;
        inner.navigation_active = true;
        assert_eq!(
            OverlayHost::clear_interactions(&mut inner, InteractionReset::GameClick),
            None
        );
        inner.manual_hotkey.reset();
        assert_eq!(
            OverlayHost::clear_interactions(&mut inner, InteractionReset::FocusLost),
            None
        );
        assert!(inner.navigation_active);
        for mode in ["hold", "hybrid"] {
            let mut inner = manual_session(mode);
            assert_eq!(
                OverlayHost::clear_interactions(&mut inner, InteractionReset::GameClick),
                None
            );
            assert!(inner.manual_hotkey.active);
        }
    }

    #[test]
    fn automatic_popup_only_captures_its_hovered_surface() {
        let mut inner = OverlayInner::default();
        inner
            .user_settings
            .insert("platformOverride".into(), json!("win32"));
        inner.user_settings.insert("manualMode".into(), json!(false));
        inner.game_state.state = "active".into();
        inner.capture_available = Some(true);
        inner.yomitan_showing = true;
        inner.text_hover_ignoring = Some(true);
        assert!(
            OverlayHost::mouse_policy(&inner).0,
            "An open dictionary must not swallow game clicks"
        );
        inner.lookup_focus_owned = true;
        assert_eq!(
            OverlayHost::mouse_policy(&inner),
            (true, true),
            "Explicit keyboard focus is independent of clickthrough"
        );
        inner.lookup_focus_owned = false;
        inner.text_hover_ignoring = Some(false);
        assert_eq!(
            OverlayHost::mouse_policy(&inner),
            (false, true),
            "The popup remains interactive and focusable"
        );
        inner.magpie_info = Some(MagpieInfo::default());
        assert!(
            OverlayHost::mouse_policy(&inner).0,
            "Magpie must use the projected hit instead"
        );
        inner.magpie_hovering = true;
        assert_eq!(OverlayHost::mouse_policy(&inner), (false, true));
        inner.user_settings.insert("manualMode".into(), json!(true));
        assert_eq!(
            OverlayHost::mouse_policy(&inner),
            (false, true),
            "Manual lookups retain explicit input ownership"
        );
    }

    #[test]
    fn repeated_native_keydown_does_not_toggle_off_until_released() {
        use ManualHotkeyAction::SetActive;
        let mut machine = ManualHotkeyMachine::default();
        assert_eq!(
            machine.signal(ManualModeType::Toggle, true, false),
            Some(SetActive(true))
        );
        assert_eq!(machine.signal(ManualModeType::Toggle, true, false), None);
        assert_eq!(machine.signal(ManualModeType::Toggle, false, false), None);
        assert_eq!(
            machine.signal(ManualModeType::Toggle, true, false),
            Some(SetActive(false))
        );
    }

    fn display(id: usize, x: f64, primary: bool) -> DisplayInfo {
        serde_json::from_value::<DisplayInfo>(json!({
            "id": id, "label": format!("DISPLAY{id}"), "scaleFactor":1.5,
            "bounds":{"x":x / 1.5,"y":0,"width":2560,"height":1440},
            "physicalBounds":{"x":x,"y":0,"width":3840,"height":2160},
            "workArea":{"x":0,"y":0,"width":2560,"height":1400},
            "physicalWorkArea":{"x":x,"y":0,"width":3840,"height":2100},
            "size":{"width":2560,"height":1440}, "workAreaSize":{"width":2560,"height":1400},
            "physicalSize":{"width":3840,"height":2160}, "physicalWorkAreaSize":{"width":3840,"height":2100},
            "primary":primary
        })).unwrap()
    }

    #[test]
    fn texthooker_uses_the_game_screen_before_monitor_settings_catch_up() {
        let mut inner = OverlayInner {
            displays: vec![display(0, 0.0, true)],
            ..OverlayInner::default()
        };
        inner.user_settings.insert(
            "monitor_to_capture_bounds".into(),
            json!({"left":0,"top":0,"width":3840,"height":2160}),
        );
        let current = [display(0, -3840.0, false), display(1, 0.0, true)];
        let game = json!({"left":-3840,"top":0,"width":3840,"height":2160});
        let pick = |screens: &[DisplayInfo], bounds: &Value| {
            OverlayHost::texthooker_display(&inner, screens, bounds).unwrap()
        };
        assert_eq!(pick(&current, &game), current[0]);
        assert_eq!(pick(&current, &Value::Null), current[1]);
        assert_eq!(pick(&current[1..], &game), current[1]);
        assert_eq!(pick(&[], &game), inner.displays[0]);
    }

    #[test]
    fn capture_bounds_override_unrelated_monitor_ids_and_order() {
        let mut inner = OverlayInner {
            displays: vec![display(0, 0.0, true), display(1, -3840.0, false)],
            ..OverlayInner::default()
        };
        inner
            .user_settings
            .insert("monitor_to_capture".into(), json!(0));
        inner
            .user_settings
            .insert("monitor_to_capture_id".into(), json!("0"));
        inner.user_settings.insert(
            "monitor_to_capture_bounds".into(),
            json!({
                "left":-3840,"top":0,"width":3840,"height":2160
            }),
        );
        assert_eq!(
            OverlayHost::resolve_display(&inner)
                .unwrap()
                .physical_bounds
                .x,
            -3840.0
        );
    }

    #[test]
    fn live_windows_session_and_magpie_override_stale_monitor_settings() {
        let right = display(0, 0.0, true);
        let left = display(1, -3840.0, false);
        let mut inner = OverlayInner {
            displays: vec![right.clone(), left.clone()],
            ..OverlayInner::default()
        };
        inner
            .user_settings
            .insert("monitor_to_capture".into(), json!(0));
        inner
            .user_settings
            .insert("monitor_to_capture_id".into(), json!("bounds:0:0:3840:2160"));
        inner.user_settings.insert(
            "monitor_to_capture_bounds".into(),
            json!({"left": 0, "top": 0, "width": 3840, "height": 2160}),
        );

        // Settled Windows game monitor beats stale user_settings.
        inner.last_window_state = Some(json!({
            "data": "active",
            "window_moving": false,
            "overlay_monitor_bounds": {"left": -3840, "top": 0, "width": 3840, "height": 2160}
        }));
        assert!(OverlayHost::has_live_session_monitor_for_platform(&inner, true));
        assert!(!OverlayHost::has_live_session_monitor_for_platform(&inner, false));
        assert_eq!(
            OverlayHost::live_session_display_for_platform(&inner, &inner.displays, true)
                .unwrap()
                .id,
            left.id
        );
        assert!(
            OverlayHost::live_session_display_for_platform(&inner, &inner.displays, false)
                .is_none()
        );
        #[cfg(windows)]
        assert_eq!(OverlayHost::resolve_display(&inner).unwrap().id, left.id);

        // Moving holds steady instead of switching displays mid-drag.
        inner.last_window_state = Some(json!({
            "data": "active",
            "window_moving": true,
            "overlay_monitor_bounds": {"left": -3840, "top": 0, "width": 3840, "height": 2160}
        }));
        assert!(
            OverlayHost::live_session_display_for_platform(&inner, &inner.displays, true).is_none()
        );

        // Active Magpie destination overrides an older window_state monitor immediately.
        inner.last_window_state = Some(json!({
            "data": "active",
            "window_moving": false,
            "overlay_monitor_bounds": {"left": 0, "top": 0, "width": 3840, "height": 2160}
        }));
        inner.magpie_info = Some(MagpieInfo {
            hwnd: 100,
            source_hwnd: 200,
            window_bounds: EdgeRect {
                left: -3840.0,
                top: 0.0,
                right: 0.0,
                bottom: 2160.0,
            },
            ..Default::default()
        });
        assert_eq!(
            OverlayHost::live_session_display_for_platform(&inner, &inner.displays, true)
                .unwrap()
                .id,
            left.id
        );
        #[cfg(windows)]
        assert_eq!(OverlayHost::resolve_display(&inner).unwrap().id, left.id);

        // Closed or minimized games without Magpie fall back to configured monitor settings.
        inner.magpie_info = None;
        for closed_state in ["closed", "minimized"] {
            inner.last_window_state = Some(json!({
                "data": closed_state,
                "window_moving": false,
                "overlay_monitor_bounds": {"left": -3840, "top": 0, "width": 3840, "height": 2160}
            }));
            assert!(!OverlayHost::has_live_session_monitor_for_platform(&inner, true));
            assert!(
                OverlayHost::live_session_display_for_platform(&inner, &inner.displays, true)
                    .is_none()
            );
            #[cfg(windows)]
            assert_eq!(OverlayHost::resolve_display(&inner).unwrap().id, right.id);
        }
    }

    #[test]
    fn hachidori_external_links_allow_only_plain_web_urls() {
        assert!(normalize_external_http_url("https://jisho.org/search/食べる").is_ok());
        for url in [
            "javascript:alert(1)",
            "file:///C:/secret",
            "https://user:pass@example.com",
            "https://example.com\n",
        ] {
            assert!(normalize_external_http_url(url).is_err(), "{url}");
        }
    }

    #[test]
    fn hybrid_release_depends_on_a_visible_popup_and_the_physical_key() {
        use ManualHotkeyAction::{CheckPopup, SetActive};
        let mut m = ManualHotkeyMachine::default();
        let mode = ManualModeType::Hybrid;
        assert_eq!(m.signal(mode, true, false), Some(SetActive(true)));
        assert_eq!(m.signal(mode, false, false), Some(CheckPopup(1)));
        assert!(m.active);
        assert!(m.finish_popup_check(1, mode, false));
        assert!(!m.popup_closed(mode));
        assert_eq!(m.signal(mode, true, false), Some(SetActive(true)));
        assert_eq!(m.signal(mode, false, false), Some(CheckPopup(2)));
        assert!(
            !m.finish_popup_check(2, mode, true),
            "popup already painted in renderer"
        );
        assert!(
            !m.finish_popup_check(1, mode, false),
            "reply from a previous hold"
        );
        assert!(m.active);
        assert_eq!(m.signal(mode, true, true), None);
        assert!(!m.popup_closed(mode), "a second hold owns the reveal");
        assert_eq!(m.signal(mode, false, true), None);
        assert!(m.popup_closed(mode));
        assert!(!m.popup_closed(mode));
        assert!(!m.active);
    }

    #[test]
    fn manual_hotkey_machine_handles_hold_and_toggle_modes() {
        use ManualHotkeyAction::SetActive;
        let mut m = ManualHotkeyMachine::default();
        // Hold mode
        assert_eq!(
            m.signal(ManualModeType::Hold, true, false),
            Some(SetActive(true))
        );
        assert_eq!(m.signal(ManualModeType::Hold, true, false), None); // idempotent repeat
        assert!(m.active);
        assert_eq!(
            m.signal(ManualModeType::Hold, false, false),
            Some(SetActive(false))
        );
        assert!(!m.active);

        // Toggle mode
        assert_eq!(
            m.signal(ManualModeType::Toggle, true, false),
            Some(SetActive(true))
        );
        assert_eq!(m.signal(ManualModeType::Toggle, false, false), None);
        assert!(m.active);
        assert_eq!(
            m.signal(ManualModeType::Toggle, true, false),
            Some(SetActive(false))
        );
        assert_eq!(m.signal(ManualModeType::Toggle, false, false), None);
        assert!(!m.active);
    }

    #[test]
    fn manual_hotkey_focus_policy_distinguishes_modifiers_from_other_bindings() {
        use ManualHotkeyAction::SetActive;
        for (hotkey, modifier_only) in [
            ("Shift", true),
            ("Ctrl+Alt", true),
            ("Shift+Space", false),
            ("Mouse4", false),
        ] {
            for strict in [None, Some(true), Some(false)] {
                let mut inner = OverlayInner::default();
                inner.game_state.state = "background".into();
                inner
                    .user_settings
                    .insert("showHotkey".into(), json!(hotkey));
                if let Some(value) = strict {
                    inner
                        .user_settings
                        .insert("requireGameFocusForPushToShow".into(), json!(value));
                } else {
                    inner.user_settings.remove("requireGameFocusForPushToShow");
                }
                let allowed = strict == Some(false) && !modifier_only;
                assert_eq!(
                    OverlayHost::manual_hotkey_signal(&mut inner, true, || false),
                    allowed.then_some(SetActive(true))
                );
                assert_eq!(
                    OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                    None,
                    "a repeat cannot activate after focus returns"
                );
                assert_eq!(
                    OverlayHost::manual_hotkey_signal(&mut inner, false, || unreachable!()),
                    allowed.then_some(SetActive(false))
                );
                assert_eq!(
                    OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                    Some(SetActive(true))
                );
            }
        }
    }

    #[test]
    fn focused_overlay_can_dismiss_or_continue_an_existing_manual_activation() {
        use ManualHotkeyAction::SetActive;
        for mode in ["hold", "toggle", "hybrid"] {
            let mut inner = OverlayInner::default();
            inner.game_state.state = "active".into();
            inner
                .user_settings
                .insert("manualModeType".into(), json!(mode));
            inner
                .user_settings
                .insert("showHotkey".into(), json!("Shift"));
            inner.overlay_focused = true;
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || false),
                None,
                "overlay focus alone cannot open Push to Show"
            );
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, false, || unreachable!()),
                None
            );
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                Some(SetActive(true))
            );

            inner.game_state.state = "obscured".into();
            inner.yomitan_showing = mode == "hybrid";
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, false, || unreachable!()),
                (mode == "hold").then_some(SetActive(false))
            );
            if mode == "hold" {
                continue;
            }

            assert!(inner.manual_hotkey.active);
            inner.game_state.state = "background".into();
            inner.overlay_focused = false;
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || false),
                None,
                "a shortcut in another app cannot dismiss an active overlay"
            );
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, false, || unreachable!()),
                None
            );
            inner.overlay_focused = true;
            assert_eq!(
                OverlayHost::manual_hotkey_signal(&mut inner, true, || false),
                (mode == "toggle").then_some(SetActive(false))
            );
            assert_eq!(inner.manual_hotkey.active, mode == "hybrid");
        }
    }

    #[test]
    fn effective_platform_prefers_valid_override() {
        let mut s = default_user_settings_map();
        assert_eq!(resolve_effective_platform(&s), effective_platform());
        s.insert("platformOverride".into(), json!("linux"));
        assert_eq!(resolve_effective_platform(&s), "linux");
        s.insert("platformOverride".into(), json!("invalid_os"));
        assert_eq!(resolve_effective_platform(&s), effective_platform());
    }

    #[test]
    fn native_overlay_result_only_forwards_unbacked_non_empty_final_scans() {
        let base = json!({
            "type": "word_coordinates",
            "is_final": true,
            "data": [{"text": "日本語"}],
        });
        assert!(OverlayHost::is_unbacked_scan(&base));

        // Text-driven scans originated in Python: never bounce them back.
        let mut with_line_id = base.clone();
        with_line_id["line_id"] = json!("hook-line-1");
        assert!(!OverlayHost::is_unbacked_scan(&with_line_id));

        // Partial scans, coordinate-only reprojections, and empty scans stay in Rust.
        let mut partial = base.clone();
        partial["is_final"] = json!(false);
        assert!(!OverlayHost::is_unbacked_scan(&partial));

        let mut reprojected = base.clone();
        reprojected["coordinates_only"] = json!(true);
        assert!(!OverlayHost::is_unbacked_scan(&reprojected));

        let mut empty = base.clone();
        empty["data"] = json!([{"text": "   "}]);
        assert!(!OverlayHost::is_unbacked_scan(&empty));
    }

    #[test]
    fn build_translate_request_falls_back_to_rust_cached_overlay_text() {
        let cached = json!({
            "type": "word_coordinates",
            "data": [{"text": "一行目"}, {"text": "二行目"}],
        });
        assert_eq!(
            OverlayHost::build_translate_request(&Value::Null, &cached),
            json!({"type": "translate-request", "text": "一行目\n二行目"})
        );
        assert_eq!(
            OverlayHost::build_translate_request(&Value::Null, &Value::Null),
            json!({"type": "translate-request"})
        );
        assert_eq!(
            OverlayHost::build_translate_request(
                &json!({"request_id": "req-1", "blocks": [{"id": "0", "text": "猫"}]}),
                &cached,
            ),
            json!({"type": "translate-request", "request_id": "req-1", "blocks": [{"id": "0", "text": "猫"}]})
        );
    }

    #[tokio::test]
    async fn pending_vn_guide_payload_replays_when_guide_becomes_available() {
        let dir = tempfile::tempdir().unwrap();
        let game = dir.path().join("game");
        std::fs::create_dir(&game).unwrap();
        std::fs::write(
            game.join("guide.json"),
            json!({"title":"Muv-Luv EXTRA","routes":[{"id":"chizuru","title":"Chizuru","reviewed":true}]})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            game.join("route_chizuru.json"),
            json!([{"simpleJp":"物理準備室に行く"}]).to_string(),
        )
        .unwrap();
        let settings = json!({
            "vnGuideEnabled": true,
            "vnGuideUrl": game.to_string_lossy(),
            "vnGuideMode": "auto",
            "vnGuideAutoAdvance": true
        })
        .as_object()
        .unwrap()
        .clone();

        let host = OverlayHost::default();
        let mut ctrl = VnGuideController::new(crate::test_http_client(), dir.path());
        ctrl.configure(&settings, false).await;
        ctrl.set_available(false, None);

        let choice_frame = json!({
            "type": "word_coordinates",
            "is_final": true,
            "line_id": "cropper-1",
            "presence_id": "cropper-1",
            "data": [
                {"text": "1.屋上に行く", "bounding_rect": {"x1": 0.42, "y1": 0.85, "x3": 0.58, "y3": 0.89}},
                {"text": "2.物理準備室に行く", "bounding_rect": {"x1": 0.39, "y1": 0.90, "x3": 0.62, "y3": 0.94}}
            ]
        });
        assert!(OverlayHost::is_cacheable_vn_guide_payload(&choice_frame));
        assert!(!OverlayHost::is_cacheable_vn_guide_payload(
            &json!({"type": "word_coordinates", "data": []})
        ));
        assert!(!OverlayHost::is_cacheable_vn_guide_payload(
            &json!({"type": "word_coordinates", "supplemental": true, "data": [{"text": "a"}]})
        ));

        // While obscured/unavailable, the frame is stashed and not yet detected.
        assert!(!ctrl.observe(&choice_frame));
        assert_eq!(ctrl.snapshot()["detected"], false);
        host.inner.lock().unwrap().pending_vn_guide_payload = Some(choice_frame);
        assert!(!host.replay_pending_vn_guide_payload(&mut ctrl));

        // Once the game window becomes available again, replaying detects the choice immediately.
        ctrl.set_available(true, None);
        assert!(host.replay_pending_vn_guide_payload(&mut ctrl));
        assert_eq!(ctrl.snapshot()["detected"], true);
        assert_eq!(ctrl.snapshot()["visible"], true);
        assert!(host.inner.lock().unwrap().pending_vn_guide_payload.is_none());
    }

    #[test]
    fn vn_guide_placement_follows_window_scales_with_size_and_maps_magpie() {
        use crate::overlay_magpie::{RectF64, SizeF64};
        let make_display = |id, x, y, w, h, work_h, sf: f64| DisplayInfo {
            id,
            label: format!("Display {id}"),
            scale_factor: sf,
            bounds: RectF64 { x: x / sf, y: y / sf, width: w / sf, height: h / sf },
            work_area: RectF64 { x: x / sf, y: y / sf, width: w / sf, height: work_h / sf },
            size: SizeF64 { width: w / sf, height: h / sf },
            work_area_size: SizeF64 { width: w / sf, height: work_h / sf },
            physical_bounds: RectF64 { x, y, width: w, height: h },
            physical_work_area: RectF64 { x, y, width: w, height: work_h },
            physical_size: SizeF64 { width: w, height: h },
            physical_work_area_size: SizeF64 { width: w, height: work_h },
            primary: id == 0,
        };
        let primary = make_display(0, 0.0, 0.0, 1920.0, 1080.0, 1040.0, 1.0);
        let secondary = make_display(1, -1920.0, 0.0, 1920.0, 1080.0, 1040.0, 1.0);
        let displays = vec![primary.clone(), secondary.clone()];
        let snap = json!({
            "displayStyle": "card",
            "followWindow": true,
            "scaleWithWindow": true,
            "saveNotice": false,
            "saveInstructions": []
        });

        // Follows an 800x600 windowed game at (300, 150) and scales down to the 0.55x floor.
        let ws = json!({
            "data": "active",
            "is_fullscreen": false,
            "target_client_rect": {"left": 300, "top": 150, "right": 1100, "bottom": 750, "width": 800, "height": 600}
        });
        let (px, py, pw, ph, sf, hud_scale) = resolve_vn_guide_physical_placement(
            &displays, Some(&primary), Some(&ws), None, &snap,
        );
        assert_eq!((px, py, pw, ph, sf, hud_scale), (310, 160, 220, 146, 1.0, 0.55));

        // Falls back to target_window_rect with title-bar inset when client rect is absent.
        let ws_win_only = json!({
            "data": "active",
            "is_fullscreen": false,
            "target_window_rect": {"left": 300, "top": 100, "right": 1100, "bottom": 740, "width": 800, "height": 640}
        });
        let (px2, py2, pw2, ph2, _, hud_scale2) = resolve_vn_guide_physical_placement(
            &displays, Some(&primary), Some(&ws_win_only), None, &snap,
        );
        // 640 * 0.06 = 38.4 inset => top = 138.4, height = 601.6 => margin 10 => y ~ 148
        assert_eq!((px2, pw2, ph2, hud_scale2), (310, 220, 146, 0.55));
        assert!((py2 - 148).abs() <= 1, "expected title-bar inset near 148, got {py2}");

        // Follows a window on a negative-X secondary display and clamps partially off-screen top-left.
        let ws_secondary = json!({
            "data": "active",
            "is_fullscreen": false,
            "target_client_rect": {"left": -2000, "top": -40, "right": -1000, "bottom": 660, "width": 1000, "height": 700}
        });
        let (sx, sy, sw, sh, _, s_scale) = resolve_vn_guide_physical_placement(
            &displays, Some(&primary), Some(&ws_secondary), None, &snap,
        );
        // Clamped visible rect on secondary: x=-1920..=-1000 (w=920), y=0..=660 (h=660) => floor 0.55
        assert_eq!((sx, sy, sw, sh, s_scale), (-1910, 10, 220, 146, 0.55));

        // Maps through Magpie destination bounds when scaling is active (1080p -> 0.75x; 1440p -> 1.0x).
        let magpie = MagpieInfo {
            source_window_bounds: EdgeRect { left: 300.0, top: 150.0, right: 1100.0, bottom: 750.0 },
            window_bounds: EdgeRect { left: 0.0, top: 0.0, right: 1920.0, bottom: 1080.0 },
            ..Default::default()
        };
        let (mx, my, mw, mh, _, m_scale) = resolve_vn_guide_physical_placement(
            &displays, Some(&primary), Some(&ws), Some(&magpie), &snap,
        );
        assert_eq!((mx, my, mw, mh, m_scale), (14, 14, 300, 185, 0.75));

        let qhd = make_display(0, 0.0, 0.0, 2560.0, 1440.0, 1400.0, 1.0);
        let magpie_qhd = MagpieInfo {
            source_window_bounds: EdgeRect { left: 300.0, top: 150.0, right: 1100.0, bottom: 750.0 },
            window_bounds: EdgeRect { left: 0.0, top: 0.0, right: 2560.0, bottom: 1440.0 },
            ..Default::default()
        };
        let (qx, qy, qw, qh, _, q_scale) = resolve_vn_guide_physical_placement(
            &[qhd.clone()], Some(&qhd), Some(&ws), Some(&magpie_qhd), &snap,
        );
        assert_eq!((qx, qy, qw, qh, q_scale), (18, 18, 400, 246, 1.0));

        // Respects followWindow = false by pinning to the overlay display work area.
        let pinned_snap = json!({
            "displayStyle": "card",
            "followWindow": false,
            "scaleWithWindow": true,
            "saveNotice": false,
            "saveInstructions": []
        });
        let (fx, fy, fw, fh, _, f_scale) = resolve_vn_guide_physical_placement(
            &displays, Some(&primary), Some(&ws), None, &pinned_snap,
        );
        assert_eq!((fx, fy, fw, fh, f_scale), (13, 13, 288, 177, 0.72));

        // Scales physical pixels accurately on a 125% DPI display.
        let hidpi = make_display(0, 0.0, 0.0, 1920.0, 1080.0, 1030.0, 1.25);
        let ws_hidpi = json!({
            "data": "active",
            "is_fullscreen": false,
            "target_client_rect": {"left": 300, "top": 150, "right": 1580, "bottom": 870, "width": 1280, "height": 720}
        });
        let (hx, hy, hw, hh, hsf, h_scale) = resolve_vn_guide_physical_placement(
            &[hidpi.clone()], Some(&hidpi), Some(&ws_hidpi), None, &snap,
        );
        // Logical window 1024x576 => floor 0.55 => logical HUD 220x146, margin 10 => physical 275x183 at (313, 163)
        assert_eq!((hx, hy, hw, hh, hsf, h_scale), (313, 163, 275, 183, 1.25, 0.55));

        // Corner anchoring places the card cleanly at the bottom-right of the tracked game window.
        let mut br_snap = snap.clone();
        br_snap["anchor"] = json!("bottom-right");
        let (brx, bry, brw, brh, _, br_scale) = resolve_vn_guide_physical_placement(
            &displays, Some(&primary), Some(&ws), None, &br_snap,
        );
        assert_eq!((brx, bry, brw, brh, br_scale), (870, 594, 220, 146, 0.55));
    }

    #[test]
    fn vn_guide_hidden_for_window_move_only_when_following_window() {
        let following = json!({"followWindow": true});
        let pinned = json!({"followWindow": false});
        let moving = json!({"data": "active", "window_moving": true});
        let settled = json!({"data": "active", "window_moving": false});
        let legacy = json!({"data": "active"});

        assert!(vn_guide_hidden_for_window_move(Some(&moving), &following));
        assert!(!vn_guide_hidden_for_window_move(Some(&settled), &following));
        assert!(!vn_guide_hidden_for_window_move(Some(&legacy), &following));
        assert!(!vn_guide_hidden_for_window_move(None, &following));
        assert!(!vn_guide_hidden_for_window_move(Some(&moving), &pinned));
    }

    #[test]
    fn vn_guide_hidden_for_occlusion_checks_overlap_setting_drag_and_self_hwnd() {
        let ws = json!({
            "data": "background",
            "occlusion_rects": [
                {"left": 0, "top": 0, "right": 500, "bottom": 300, "hwnd": 100},
                {"left": 800, "top": 0, "right": 1200, "bottom": 300, "hwnd": 200}
            ]
        });

        // Overlapping a covering window hides the VN Guide HUD.
        assert!(vn_guide_hidden_for_occlusion(Some(&ws), true, false, 100, 100, 220, 140, None));
        // Touching the edge or sitting outside all covering rects keeps it visible.
        assert!(!vn_guide_hidden_for_occlusion(Some(&ws), true, false, 500, 100, 220, 140, None));
        assert!(!vn_guide_hidden_for_occlusion(Some(&ws), true, false, 100, 350, 220, 140, None));
        // Respects hideCoveredText = false and active header drags.
        assert!(!vn_guide_hidden_for_occlusion(Some(&ws), false, false, 100, 100, 220, 140, None));
        assert!(!vn_guide_hidden_for_occlusion(Some(&ws), true, true, 100, 100, 220, 140, None));
        // Never self-occludes against its own HWND.
        assert!(!vn_guide_hidden_for_occlusion(Some(&ws), true, false, 100, 100, 220, 140, Some(100)));
        assert!(vn_guide_hidden_for_occlusion(Some(&ws), true, false, 900, 100, 220, 140, Some(100)));
        // Missing or empty occlusion rects keep it visible.
        let clear = json!({"data": "active", "occlusion_rects": []});
        assert!(!vn_guide_hidden_for_occlusion(Some(&clear), true, false, 100, 100, 220, 140, None));
        assert!(!vn_guide_hidden_for_occlusion(None, true, false, 100, 100, 220, 140, None));
    }

    #[tokio::test]
    async fn vn_guide_availability_tracks_minimized_and_obscured_immediately() {
        let dir = tempfile::tempdir().unwrap();
        let game = dir.path().join("game");
        std::fs::create_dir(&game).unwrap();
        std::fs::write(
            game.join("guide.json"),
            json!({"title":"Test VN","routes":[{"id":"r1","title":"Route 1","reviewed":true}]})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            game.join("route_r1.json"),
            json!([{"simpleJp":"公園に行く"}]).to_string(),
        )
        .unwrap();
        let settings = json!({
            "vnGuideEnabled": true,
            "vnGuideUrl": game.to_string_lossy(),
            "vnGuideMode": "always",
            "vnGuideAutoAdvance": true
        })
        .as_object()
        .unwrap()
        .clone();

        let host = OverlayHost::default();
        {
            let mut inner = host.inner.lock().unwrap();
            inner.running = true;
            inner.capture_available = Some(true);
            inner.game_state.state = "active".into();
        }
        let mut ctrl = VnGuideController::new(crate::test_http_client(), dir.path());
        ctrl.configure(&settings, false).await;

        assert!(host.reconcile_vn_guide_ctrl_available(&mut ctrl, Some("Guide game")));
        assert_eq!(ctrl.snapshot()["visible"], true);

        // Obscured keeps capture_available == Some(true) from OBS, yet VN guide must hide immediately.
        {
            let mut inner = host.inner.lock().unwrap();
            inner.capture_available = Some(true);
            inner.game_state.state = "obscured".into();
        }
        assert!(!host.vn_guide_capture_available());
        assert!(host.reconcile_vn_guide_ctrl_available(&mut ctrl, None));
        assert_eq!(ctrl.snapshot()["visible"], false);

        // Restoring to active makes VN guide visible again immediately.
        {
            let mut inner = host.inner.lock().unwrap();
            inner.game_state.state = "active".into();
        }
        assert!(host.vn_guide_capture_available());
        assert!(host.reconcile_vn_guide_ctrl_available(&mut ctrl, None));
        assert_eq!(ctrl.snapshot()["visible"], true);

        // Minimized must hide immediately even if OBS fallback capture reports available == Some(true).
        {
            let mut inner = host.inner.lock().unwrap();
            inner.capture_available = Some(true);
            inner.game_state.state = "minimized".into();
        }
        assert!(!host.vn_guide_capture_available());
        assert!(host.reconcile_vn_guide_ctrl_available(&mut ctrl, None));
        assert_eq!(ctrl.snapshot()["visible"], false);

        // Returning to background makes VN guide visible again.
        {
            let mut inner = host.inner.lock().unwrap();
            inner.game_state.state = "background".into();
        }
        assert!(host.vn_guide_capture_available());
        assert!(host.reconcile_vn_guide_ctrl_available(&mut ctrl, None));
        assert_eq!(ctrl.snapshot()["visible"], true);
    }

    #[test]
    fn vn_guide_ignore_cursor_payload_toggles_forwarding_and_hover_passthrough() {
        let card = json!({"displayStyle": "card", "hoverControls": true});
        assert_eq!(
            OverlayHost::vn_guide_ignore_cursor_payload(&card, false),
            json!({"ignore": false, "forward": false})
        );
        assert_eq!(
            OverlayHost::vn_guide_ignore_cursor_payload(&card, true),
            json!({"ignore": false, "forward": false})
        );

        let text_off = json!({"displayStyle": "text", "hoverControls": false});
        assert_eq!(
            OverlayHost::vn_guide_ignore_cursor_payload(&text_off, false),
            json!({"ignore": true, "forward": false})
        );
        assert_eq!(
            OverlayHost::vn_guide_ignore_cursor_payload(&text_off, true),
            json!({"ignore": true, "forward": false})
        );

        let text_on = json!({"displayStyle": "text", "hoverControls": true});
        assert_eq!(
            OverlayHost::vn_guide_ignore_cursor_payload(&text_on, false),
            json!({"ignore": true, "forward": true})
        );
        assert_eq!(
            OverlayHost::vn_guide_ignore_cursor_payload(&text_on, true),
            json!({"ignore": false, "forward": true})
        );
    }

    #[test]
    fn vn_guide_pointer_projects_magpie_captured_cursor_into_hud_viewport() {
        let magpie = MagpieInfo {
            hwnd: 123,
            source_hwnd: 456,
            window_bounds: EdgeRect {
                left: 0.0,
                top: 0.0,
                right: 2560.0,
                bottom: 1440.0,
            },
            source_window_bounds: EdgeRect {
                left: 100.0,
                top: 200.0,
                right: 1380.0,
                bottom: 920.0,
            },
            ..MagpieInfo::default()
        };
        let raw = json!({
            "x": 999.0,
            "y": 999.0,
            "screenX": 120,
            "screenY": 215,
            "originX": 18,
            "originY": 18,
            "scale": 1.0,
            "buttons": 0
        });

        // Without Magpie, the pre-computed ScreenToClient viewport coords pass straight through.
        let direct = OverlayHost::project_vn_guide_pointer(&raw, None, false, Some((18, 18)), 1.0);
        assert_eq!(direct["x"], json!(999.0));
        assert_eq!(direct["y"], json!(999.0));

        // With Magpie cursor capture active, source coords (120, 215) project to ~(40, 30) on the
        // 2560x1440 destination, then subtract the VN guide window origin (18, 18).
        let captured =
            OverlayHost::project_vn_guide_pointer(&raw, Some(&magpie), true, Some((18, 18)), 1.0);
        assert_eq!(captured["x"], json!(22.0));
        assert_eq!(captured["y"], json!(12.0));

        // On 150% DPI scaling, logical coordinates divide by scale factor.
        let hidpi =
            OverlayHost::project_vn_guide_pointer(&raw, Some(&magpie), true, Some((18, 18)), 1.5);
        assert!((hidpi["x"].as_f64().unwrap() - (22.0 / 1.5)).abs() < 1e-6);
        assert!((hidpi["y"].as_f64().unwrap() - (12.0 / 1.5)).abs() < 1e-6);

        // Once Magpie releases the cursor to the hovered HUD, raw physical screen coords are used.
        let released_raw = json!({
            "x": 50.0,
            "y": 30.0,
            "screenX": 68,
            "screenY": 48,
            "originX": 18,
            "originY": 18,
            "scale": 1.0,
            "buttons": 0
        });
        let released = OverlayHost::project_vn_guide_pointer(
            &released_raw,
            Some(&magpie),
            false,
            Some((18, 18)),
            1.0,
        );
        assert_eq!(released["x"], json!(50.0));
        assert_eq!(released["y"], json!(30.0));

        // Cursor outside source bounds while captured projects off-screen so hover closes cleanly.
        let outside_raw = json!({
            "x": 10.0,
            "y": 10.0,
            "screenX": 10,
            "screenY": 10,
            "originX": 18,
            "originY": 18,
            "scale": 1.0,
            "buttons": 0
        });
        let outside = OverlayHost::project_vn_guide_pointer(
            &outside_raw,
            Some(&magpie),
            true,
            Some((18, 18)),
            1.0,
        );
        assert!(outside["x"].as_f64().unwrap() < -1.0e9);
        assert!(outside["y"].as_f64().unwrap() < -1.0e9);
    }

    #[test]
    fn settings_painted_focuses_initial_open_without_stealing_on_background_refresh() {
        let mut pending = true;
        // First paint after creating the hidden settings window must reveal and focus it.
        assert!(OverlayHost::consume_settings_painted_focus(&mut pending, false));
        assert!(!pending);
        // Subsequent background preload refreshes while already visible must not steal focus.
        assert!(!OverlayHost::consume_settings_painted_focus(&mut pending, true));
        // If the window is hidden again, painted still reveals it.
        assert!(OverlayHost::consume_settings_painted_focus(&mut pending, false));
    }

    #[test]
    fn macos_manual_hotkey_focus_falls_back_when_no_target_id_is_tracked() {
        // macOS OBS Display/Application Capture or fallback has target_id=None, target_pid=None,
        // and session.rs reports "background" (never "active"). Must allow Push-to-Show.
        assert!(resolve_manual_hotkey_focus(
            true,
            false,
            None,
            None,
            false,
            |_| unreachable!(),
            |_| unreachable!(),
        ));
        // When macOS knows the target PID (even without a CGWindowID), enforce frontmost PID.
        assert!(!resolve_manual_hotkey_focus(
            true,
            false,
            None,
            Some(4242),
            false,
            |_| unreachable!(),
            |pid| pid == 9999,
        ));
        assert!(resolve_manual_hotkey_focus(
            true,
            false,
            None,
            Some(4242),
            false,
            |_| unreachable!(),
            |pid| pid == 4242,
        ));
        // When macOS has both target window ID and PID, match either window or frontmost PID.
        assert!(resolve_manual_hotkey_focus(
            true,
            false,
            Some(77),
            Some(4242),
            false,
            |_| false,
            |pid| pid == 4242,
        ));
        assert!(!resolve_manual_hotkey_focus(
            true,
            false,
            Some(77),
            Some(4242),
            false,
            |_| false,
            |_| false,
        ));
        // Non-macOS without Wayland portal keeps existing reported_focused check when target_id=None.
        assert!(!resolve_manual_hotkey_focus(
            false,
            false,
            None,
            None,
            false,
            |_| unreachable!(),
            |_| unreachable!(),
        ));
        assert!(resolve_manual_hotkey_focus(
            false,
            false,
            None,
            None,
            true,
            |_| unreachable!(),
            |_| unreachable!(),
        ));
    }

    #[test]
    fn input_server_disconnect_only_resets_when_input_server_owns_interaction() {
        assert!(!should_reset_interactions_on_input_disconnect("electron", false));
        assert!(should_reset_interactions_on_input_disconnect("electron", true));
        assert!(should_reset_interactions_on_input_disconnect("input_server", false));
    }

    #[test]
    fn local_loopback_http_url_detection_matches_only_local_http() {
        for (raw, expected) in [
            ("http://localhost:7275/textfeed", true),
            ("http://127.0.0.1:7275/textfeed", true),
            ("http://[::1]:7275/textfeed", true),
            ("https://localhost:7275/textfeed", false),
            ("https://example.com/textfeed", false),
            ("http://example.com/textfeed", false),
        ] {
            let parsed = url::Url::parse(raw).unwrap();
            assert_eq!(is_local_loopback_http_url(&parsed), expected, "{raw}");
        }
    }

    #[test]
    fn active_companion_page_suppresses_overlay_capture_lookups_and_vn_guide() {
        for aux_label in [OVERLAY_TEXTHOOKER_LABEL, OVERLAY_CUSTOM_PAGE_LABEL] {
            let host = OverlayHost::default();
            {
                let mut inner = host.inner.lock().unwrap();
                inner.running = true;
                inner
                    .user_settings
                    .insert("platformOverride".into(), json!("win32"));
                inner.user_settings.insert("manualMode".into(), json!(false));
                inner.capture_available = Some(true);
                inner.game_state.state = "active".into();
                inner.text_hover_ignoring = Some(false);
                inner.yomitan_showing = true;
                inner.lookup_focus_owned = true;
                assert!(OverlayHost::capture_available(&inner));
                assert!(OverlayHost::can_show_main_overlay(&inner));
                assert!(OverlayHost::routes_text_hover(&inner));
                assert_eq!(OverlayHost::mouse_policy(&inner), (false, true));
            }
            assert!(host.vn_guide_capture_available());

            {
                let mut inner = host.inner.lock().unwrap();
                inner.active_aux_window = Some(aux_label.into());
                assert!(!OverlayHost::capture_available(&inner));
                assert!(!OverlayHost::can_show_main_overlay(&inner));
                assert!(!OverlayHost::routes_text_hover(&inner));
                assert_eq!(OverlayHost::mouse_policy(&inner), (true, false));
                assert_eq!(
                    OverlayHost::manual_hotkey_signal(&mut inner, true, || true),
                    None
                );
            }
            assert!(!host.vn_guide_capture_available());

            {
                let mut inner = host.inner.lock().unwrap();
                inner.active_aux_window = None;
                inner.manual_hotkey.reset();
                assert!(OverlayHost::capture_available(&inner));
                assert!(OverlayHost::can_show_main_overlay(&inner));
                assert!(OverlayHost::routes_text_hover(&inner));
                assert_eq!(OverlayHost::mouse_policy(&inner), (false, true));
            }
            assert!(host.vn_guide_capture_available());
        }
    }

    #[test]
    fn reset_interactions_keeps_texthooker_pause_only_while_texthooker_is_active() {
        let mut inner = OverlayInner::default();
        inner.pause_sources.insert("texthooker_hotkey".into());
        inner.pause_sources.insert("manual_hotkey".into());
        inner.pause_sources.insert("gamepad_navigation".into());

        inner.active_aux_window = Some(OVERLAY_TEXTHOOKER_LABEL.into());
        let mut released = OverlayHost::reset_interactions_pause_sources(&inner);
        released.sort();
        assert_eq!(released, vec!["gamepad_navigation", "manual_hotkey"]);

        inner.active_aux_window = Some(OVERLAY_CUSTOM_PAGE_LABEL.into());
        let mut released_custom = OverlayHost::reset_interactions_pause_sources(&inner);
        released_custom.sort();
        assert_eq!(
            released_custom,
            vec!["gamepad_navigation", "manual_hotkey", "texthooker_hotkey"]
        );

        inner.active_aux_window = None;
        let mut released_none = OverlayHost::reset_interactions_pause_sources(&inner);
        released_none.sort();
        assert_eq!(
            released_none,
            vec!["gamepad_navigation", "manual_hotkey", "texthooker_hotkey"]
        );
    }

    #[test]
    fn benchmark_overlay_host_hotkey_state_transitions_10k() {
        let mut m = ManualHotkeyMachine::default();
        let started = Instant::now();
        for _ in 0..10_000 {
            let _ = m.signal(ManualModeType::Hold, true, false);
            let _ = m.signal(ManualModeType::Hold, false, false);
        }
        let elapsed = started.elapsed();
        println!(
            "[bench] overlay_manual_hotkey_10k total_ms={:.3} ns_per_cycle={:.1}",
            elapsed.as_secs_f64() * 1000.0,
            elapsed.as_secs_f64() * 1e9 / 10_000.0
        );
    }
}
