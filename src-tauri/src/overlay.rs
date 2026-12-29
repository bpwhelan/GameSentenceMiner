//! Native overlay worker. The mailbox stores one pending scan; control changes
//! invalidate an in-flight result before it can reach the webview.
use base64::{engine::general_purpose::STANDARD, Engine};
use gsm_overlay::{
    areas::OverlayAreas,
    adaptive::{self, Focus, HookTiming, LearnedDelay, Region, Retry},
    engines::Engines,
    ocr::Preprocess,
    pipeline::{self, Projection, TextBox},
    presence::{self, Decision, Landing, Presence},
    scheduling::ThreadPolicy,
};
use image::{DynamicImage, GenericImageView, RgbaImage};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use tauri::Manager;
#[cfg(windows)]
pub(crate) mod wgc;
#[cfg(not(windows))]
pub(crate) use gsm_capture::Capture;
thread_local! { static OBS_CAPTURE: std::cell::RefCell<gsm_capture::obs::Capture> = std::cell::RefCell::new(gsm_capture::obs::Capture::default()); }
#[cfg(windows)]
pub(crate) use wgc::Capture;

#[derive(Default)]
struct Inner {
    worker: Option<std::thread::JoinHandle<()>>,
    generation: u64,
    label: String,
    config: Arc<Value>,
    thread_policy: ThreadPolicy,
    preprocess_images: bool,
    pending: Option<Value>,
    requested_at: Option<Instant>,
    background: Option<Value>,
    reproject: bool,
    moving: bool,
    paused: bool,
    closed: bool,
}
fn apply_monitor_settings(config: &mut Arc<Value>, monitor_settings: Option<&Value>) {
    let Some(patch) = monitor_settings.and_then(Value::as_object) else {
        return;
    };
    if !config["settings"].is_object() {
        return;
    }
    for key in [
        "monitor_to_capture",
        "monitor_to_capture_id",
        "monitor_to_capture_bounds",
    ] {
        if let Some(value) = patch
            .get(key)
            .filter(|v| config["settings"].get(key) != Some(*v))
        {
            Arc::make_mut(config)["settings"][key] = value.clone();
        }
    }
}
#[derive(Clone)]
pub struct Overlay(Arc<(Mutex<Inner>, Condvar)>);
impl Overlay {
    pub fn new(app: tauri::AppHandle) -> Self {
        let (thread_policy, preprocess_images) = crate::ocr_coordinator::ocr_worker_settings(&app);
        let shared = Arc::new((
            Mutex::new(Inner {
                thread_policy,
                preprocess_images,
                ..Inner::default()
            }),
            Condvar::new(),
        ));
        let worker = shared.clone();
        let thread = std::thread::Builder::new()
            .name("gsm-overlay".into())
            .spawn(move || run(app, worker))
            .expect("Start native overlay worker");
        shared.0.lock().unwrap().worker = Some(thread);
        Self(shared)
    }
    pub fn set_ocr_settings(&self, policy: ThreadPolicy, preprocess_images: bool) {
        let (lock, wake) = &*self.0;
        let mut state = lock.lock().unwrap();
        if state.thread_policy != policy || state.preprocess_images != preprocess_images {
            state.thread_policy = policy;
            state.preprocess_images = preprocess_images;
            wake.notify_one();
        }
    }
    pub(crate) fn area_editor_frame(
        &self,
        app: &tauri::AppHandle,
        scene: &str,
    ) -> Result<(RgbaImage, Projection), String> {
        let mut config = self.0 .0.lock().unwrap().config.as_ref().clone();
        // Settings can be opened before the overlay worker starts.
        if config["scene"] != scene || !available(&config) {
            config = crate::text_intake::overlay_control::CaptureConfig::default()
                .refresh(app)?
                .into_iter()
                .find_map(|event| event.get("config").cloned())
                .unwrap_or(Value::Null);
            if config.is_object() {
                config["obs"] = app.state::<crate::obs::Obs>().startup_config().ok().into();
            }
        }
        if scene.is_empty() || config["scene"] != scene || !available(&config) {
            return Err("Open the game and select its capture source to edit overlay OCR areas.".into());
        }
        // Show the original frame, including pixels excluded by the previous edit.
        config["areas"] = Value::Null;
        config["settings"]["base_scale"] = json!(1.0);
        let (image, projection, _) = capture(Some(app), &config, CaptureMode::Editor, &mut Capture::default())?;
        Ok((image.into_rgba8(), projection))
    }
    pub(crate) fn ready_for_line(&self,scene:&str)->bool {
        let state=self.0.0.lock().unwrap();
        !state.closed && !state.paused && available(&state.config) && state.config["scene"].as_str().unwrap_or("")==scene
    }
    pub fn command(&self, label: &str, message: Value) -> Result<Value, String> {
        let (lock, wake) = &*self.0;
        let mut state = lock.lock().map_err(|_| "Overlay worker stopped")?;
        let previous_generation = state.generation;
        let action = message["action"].as_str().unwrap_or("configure");
        if !matches!(
            action,
            "configure" | "scan" | "background" | "reproject" | "moving" | "pause" | "stop"
        ) {
            return Err("Unknown overlay action".into());
        }
        if action == "moving" {
            let next_moving = message["moving"].as_bool().unwrap_or(false);
            if !next_moving {
                apply_monitor_settings(&mut state.config, message.get("monitor_settings"));
            }
            if state.moving && !next_moving && !state.label.is_empty() {
                state.reproject = true;
            }
            state.moving = next_moving;
            wake.notify_one();
            return Ok(json!({"generation":state.generation,"clear":false}));
        }
        if matches!(action, "stop" | "reproject") && state.label != label {
            return Ok(Value::Null);
        }
        if state.label != label {
            state.generation += 1;
            state.label = label.into();
        }
        if let Some(config) = message.get("config") {
            if state.config.as_ref() != config {
                // Capture readiness alone is not a scan trigger. Text intake
                // flushes any pending line for this scene once we're ready.
                state.generation += 1;
                state.config = Arc::new(config.clone());
            }
        }
        match action {
            "scan" => {
                state.generation += 1;
                state.pending = Some(message);
                state.requested_at = Some(Instant::now());
            }
            "background" => {
                state.background = Some(message);
            }
            "reproject" => {
                apply_monitor_settings(&mut state.config, message.get("monitor_settings"));
                state.reproject = true;
            }
            "pause" => {
                state.generation += 1;
                state.paused = message["paused"].as_bool().unwrap_or(false);
                state.pending = None;
                state.reproject = false;
            }
            "stop" => {
                state.generation += 1;
                state.label.clear();
                state.pending = None;
                state.background = None;
                state.reproject = false;
                state.moving = false;
                state.paused = false;
                state.config = Arc::default();
            }
            "configure" => {}
            _ => return Err("Unknown overlay action".into()),
        }
        wake.notify_one();
        Ok(
            json!({"generation":state.generation,"clear":previous_generation!=state.generation && (state.paused||!available(&state.config))}),
        )
    }
    pub fn join_worker(&self) {
        let worker = self.0.0.lock().unwrap().worker.take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }
    pub fn shutdown(&self) {
        let (lock, wake) = &*self.0;
        let mut state = lock.lock().unwrap();
        state.closed = true;
        state.generation += 1;
        wake.notify_one();
    }
}
fn flag(config: &Value, key: &str, default: bool) -> bool {
    config["settings"][key].as_bool().unwrap_or(default)
}
fn number(config: &Value, key: &str, default: f64) -> f64 {
    config["settings"][key]
        .as_f64()
        .filter(|n| n.is_finite())
        .unwrap_or(default)
}
fn available(config: &Value) -> bool {
    config["available"].as_bool().unwrap_or(false)
}

fn idle_wait(
    state: &Inner,
    now: Instant,
    periodic: Instant,
    presence: Option<Instant>,
) -> Option<Duration> {
    // All controls wake this worker. With no attached window there is no
    // capture, model or window lifetime left to check.
    if state.label.is_empty() {
        return None;
    }
    // Keep a low-frequency fallback for unexpectedly destroyed windows.
    let mut wait = Duration::from_secs(1);
    if !state.moving && !state.paused && available(&state.config) {
        if flag(&state.config, "periodic", false) {
            wait = wait.min(periodic.saturating_duration_since(now));
        }
        if let Some(deadline) = presence {
            wait = wait.min(deadline.saturating_duration_since(now));
        }
    }
    Some(wait)
}
/// The session can switch while a scan or a socket frame is in flight. Empty
/// frames still reach the desktop so it can clear a previous local layout.
pub(crate) fn remote_coordinates(app: &tauri::AppHandle, payload: &Value) -> bool {
    let layout = match payload["type"].as_str() {
        Some("word_coordinates") => payload,
        Some("ocr_text_revalidated") => &payload["payload"],
        _ => return false,
    };
    layout["data"].as_array().is_some_and(|rows| !rows.is_empty())
        && app.state::<crate::obs::Obs>().remote_capture_active()
}

fn emit(app: &tauri::AppHandle, label: &str, payload: Value) {
    if remote_coordinates(app, &payload) {
        return;
    }
    if let Some(host) = app.try_state::<crate::overlay_host::OverlayHost>() {
        host.observe_native_payload(app, &payload);
    }
    crate::desktop_state::emit_to_window(
        app,
        label,
        "overlay-websocket-data",
        &[json!({"type":"ws2","data":payload.to_string()})],
    );
}
pub fn clear(app: &tauri::AppHandle, label: &str) {
    emit(
        app,
        label,
        json!({"type":"word_coordinates","data":[],"native_layout":true,"blocks":[]}),
    );
}
fn run(app: tauri::AppHandle, shared: Arc<(Mutex<Inner>, Condvar)>) {
    let (lock, wake) = &*shared;
    let mut engines: Option<(PathBuf, Engines)> = None;
    let mut capture_state = Capture::default();
    let mut deadline = Instant::now();
    let mut quiet_until = Instant::now();
    let mut last_capture_use = Instant::now();
    let mut last_ocr_use = Instant::now();
    let mut last_text = String::new();
    let mut last_cursor = None;
    let mut observed_generation = 0;
    let mut watch: Option<Watch> = None;
    let mut cached: Option<CachedResult> = None;
    let mut focus = Focus::default();
    let mut focus_context = Arc::new(Value::Null);
    let mut last_projection = None;
    let mut learned_delay = LearnedDelay::default();
    let mut hook_context = Value::Null;
    let mut correction = gsm_overlay::correction::History::default();
    let clock = Instant::now();
    let mut observed_policy: Option<ThreadPolicy> = None;
    loop {
        let mut state = lock.lock().unwrap();
        if state.closed {
            break;
        }
        let preprocess_images = state.preprocess_images;
        if observed_policy.as_ref() != Some(&state.thread_policy) {
            let policy = state.thread_policy.clone();
            policy.apply_to_current_thread();
            if let Some((_, ref mut eng)) = engines {
                eng.set_thread_policy(policy.clone());
            }
            observed_policy = Some(policy);
        }
        if !state.label.is_empty() && app.get_webview_window(&state.label).is_none() {
            state.generation += 1;
            state.label.clear();
            state.pending = None;
            state.background = None;
            state.config = Arc::default();
        }
        let config_changed = !Arc::ptr_eq(&focus_context, &state.config);
        if state.generation != observed_generation {
            observed_generation = state.generation;
            watch = None;
            cached = None;
            // No replacement scan is guaranteed when the capture changes.
            if !available(&state.config) || state.paused || (config_changed && !last_text.is_empty()) {
                clear(&app, &state.label);
                last_text.clear();
            }
        }
        if config_changed {
            if focus_context["target_id"] != state.config["target_id"]
                || focus_context["scene"] != state.config["scene"]
                || focus_context["profile"] != state.config["profile"]
            {
                correction.clear();
            }
            focus.clear();
            last_projection = None;
            focus_context = state.config.clone();
        }
        if engines.is_some()
            && (state.label.is_empty() || last_ocr_use.elapsed() > Duration::from_secs(120))
        {
            engines = None;
        }
        if state.label.is_empty()
            || state.paused
            || !available(&state.config)
            || last_capture_use.elapsed() > Duration::from_secs(30)
        {
            capture_state.clear();
            OBS_CAPTURE.with(|capture| capture.borrow_mut().clear());
            gsm_capture::release_ocr_resize_buffers();
        }
        if !state.moving
            && std::mem::take(&mut state.reproject)
            && !state.paused
            && available(&state.config)
        {
            if let Some(result) = cached.as_mut() {
                // Moving a window changes its desktop projection, not its OCR.
                // Read geometry only; do not capture a frame or load an engine.
                if let Ok((monitor, capture)) = gsm_capture::source_projection(&state.config) {
                    let projection = Projection {
                        monitor,
                        capture,
                        image_size: result.projection.image_size,
                    };
                    if state.config["areas"]["rects"].as_array().is_some_and(|r| !r.is_empty()) && projection != result.projection {
                        // Legacy monitor areas stay fixed on screen when the game moves.
                        state.pending.get_or_insert_with(|| json!({"action":"scan","retries":0}));
                    } else if result.reproject(&projection) {
                        if let Some(watch) = watch.as_mut() {
                            if !watch.reproject(&projection) {
                                // Capture dimensions changed (resize): confirm once right away.
                                watch.deadline = Instant::now();
                            }
                        }
                        emit(&app, &state.label, result.payload.clone());
                    }
                }
            }
        }
        let automatic = state.pending.is_none() && state.background.is_none();
        if automatic
            && !state.paused
            && !state.moving
            && available(&state.config)
            && watch.as_ref().is_some_and(|w| Instant::now() >= w.deadline)
        {
            let generation = state.generation;
            let label = state.label.clone();
            let config = state.config.clone();
            drop(state);
            let mut current = watch.take().unwrap();
            last_capture_use = Instant::now();
            let result = poll_watch(
                &app,
                &mut current,
                &config,
                &mut capture_state,
                &mut engines,
                observed_policy.as_ref(),
                preprocess_images,
            );
            let state = lock.lock().unwrap();
            if state.generation == generation && state.label == label && !state.closed {
                match result {
                    Ok((events, ran_ocr)) => {
                        if ran_ocr {
                            last_ocr_use = Instant::now();
                        }
                        current.failures = 0;
                        if !events.is_empty() {
                            focus.clear();
                        }
                        for event in events {
                            match event["type"].as_str() {
                                Some("ocr_text_invalidated") => cached = None,
                                Some("word_coordinates") => {
                                    cached = Some(CachedResult::new(&event, &current.projection));
                                }
                                Some("ocr_text_revalidated") => {
                                    cached = Some(CachedResult::new(
                                        &event["payload"],
                                        &current.projection,
                                    ));
                                }
                                _ => {}
                            }
                            emit(&app, &label, event);
                        }
                    }
                    Err(error) => {
                        current.failures += 1;
                        crate::desktop_log::warn(
                            &app,
                            "overlay",
                            format!("Presence capture: {error}"),
                        );
                    }
                }
                if current.failures < 3 && !current.stopped {
                    watch = Some(current);
                }
            }
            continue;
        }
        let manual_pending = state
            .pending
            .as_ref()
            .and_then(|req| req["manual"].as_bool())
            .unwrap_or(false);
        if (state.moving && !manual_pending)
            || (automatic
                && (state.label.is_empty()
                    || state.paused
                    || !available(&state.config)
                    || !flag(&state.config, "periodic", false)
                    || Instant::now() < deadline))
        {
            match idle_wait(
                &state,
                Instant::now(),
                deadline,
                watch.as_ref().map(|w| w.deadline),
            ) {
                Some(wait) => drop(wake.wait_timeout(state, wait).unwrap()),
                None => drop(wake.wait(state).unwrap()),
            }
            continue;
        }
        let request = state
            .background
            .take()
            .or_else(|| state.pending.take())
            .unwrap_or_else(|| json!({"action":"scan","retries":0}));
        let generation = state.generation;
        let label = state.label.clone();
        let config = state.config.clone();
        let paused = state.paused;
        let dequeued_at = Instant::now();
        let requested_at = if automatic {
            dequeued_at
        } else {
            state.requested_at.unwrap_or(dequeued_at)
        };
        let queue_time = dequeued_at.duration_since(requested_at);
        drop(state);
        if label.is_empty()
            || !available(&config)
            || (paused && !request["manual"].as_bool().unwrap_or(false))
        {
            continue;
        }
        let interval =
            Duration::from_secs_f64(number(&config, "periodic_interval", 1.).clamp(0.1, 60.));
        if !automatic && request["text"].as_str().is_some_and(|t| !t.is_empty()) {
            quiet_until = Instant::now() + Duration::from_secs(8);
        }
        deadline = (Instant::now() + interval).max(quiet_until);
        if automatic && flag(&config, "scan_on_mouse_move", true) {
            let position = cursor();
            if position.is_some()
                && (position == last_cursor || !cursor_over_target(&config, position.unwrap()))
            {
                last_cursor = position;
                continue;
            }
            last_cursor = position;
        }
        let cancelled = || {
            let s = lock.lock().unwrap();
            s.closed || s.generation != generation || s.label != label
        };
        let result = (|| -> Result<(), String> {
            let profile = PathBuf::from(
                config["profile"]
                    .as_str()
                    .ok_or("Overlay profile is unavailable")?,
            );
            if engines.as_ref().is_none_or(|(p, _)| p != &profile) {
                let policy = observed_policy.clone().unwrap_or_default();
                engines = Some((profile.clone(), Engines::with_thread_policy(&profile, policy)));
            }
            last_capture_use = Instant::now();
            if request["action"] == "background" {
                if config["settings"]["manual_mode_desktop_background"] == "off" {
                    return Ok(());
                }
                let (image, _, _) = capture(Some(&app), &config, CaptureMode::Background, &mut capture_state)?;
                let mut bytes = std::io::Cursor::new(Vec::new());
                image
                    .write_to(&mut bytes, image::ImageFormat::Jpeg)
                    .map_err(|e| e.to_string())?;
                let state = lock.lock().unwrap();
                if state.generation == generation {
                    emit(
                        &app,
                        &label,
                        json!({"type":"manual_mode_background","image":format!("data:image/jpeg;base64,{}",STANDARD.encode(bytes.into_inner()))}),
                    );
                }
                return Ok(());
            }
            let language = config["language"].as_str().unwrap_or("ja");
            let engine = overlay_engine(&config);
            let preprocess = Preprocess::for_engine(engine, preprocess_images);
            let mode = CaptureMode::Scan(preprocess);
            engines.as_mut().unwrap().1.retain_for(&[engine, presence_engine(&config)]);
            if request["recovery"] == true {
                let mut landing = Landing::default();
                for _ in 0..8 {
                    if cancelled() {
                        return Ok(());
                    }
                    let Ok((image, _, _)) =
                        capture(Some(&app), &config, mode, &mut capture_state)
                    else {
                        break;
                    };
                    if landing.observe(&image) {
                        break;
                    }
                    if !wait_until(
                        &shared,
                        generation,
                        Instant::now() + Duration::from_millis(150),
                    ) {
                        return Ok(());
                    }
                }
            }
            let attempts = scan_attempts(&config, &request);
            let reference = request["text"].as_str().unwrap_or("");
            let recycled = request["line_id"].as_str().map(|id| {
                let scene = config["scene"].as_str().unwrap_or("");
                request["line_scene"]
                    .as_str()
                    .is_none_or(|line_scene| line_scene == scene)
                    && app
                        .state::<crate::recycled_lines::Recycled>()
                        .verdict(&app, scene, id, reference)
            });
            let learn = matches!(request["source"].as_str(), Some("texthook" | "hooker"))
                && local_engine(engine)
                && !reference.is_empty()
                && request["manual"] != true
                && request["precomputed"].is_null();
            let mut hook_timing = HookTiming::new(reference);
            let mut initial_delay = 0.;
            if learn {
                let context = json!([
                    config["scene"],
                    config["target_id"],
                    language,
                    request["source_instance"]
                ]);
                if context != hook_context {
                    learned_delay = LearnedDelay::default();
                    hook_context = context;
                }
                initial_delay = learned_delay.delay;
                if !wait_until(
                    &shared,
                    generation,
                    requested_at + Duration::from_secs_f64(initial_delay),
                ) {
                    return Ok(());
                }
            }
            let mut retry = Retry::new(
                reference,
                attempts,
                flag(&config, "adaptive_ocr_retries", false),
            );
            let mut ocr_time = Duration::ZERO;
            let mut frame_time = Duration::ZERO;
            let mut resize_time = Duration::ZERO;
            let mut tries = 0;
            let supplied = &request["precomputed"];
            let coordinate_source = direct_coordinate_source(&config, &request);
            loop {
                if cancelled() {
                    break;
                }
                let mut timer = gsm_overlay::timing::Timer::new("scan");
                let captured_at = Instant::now();
                let (input, projection, timing) = scan_input(
                    &config,
                    coordinate_source.map(|_| supplied),
                    language,
                    || gsm_capture::source_projection(&config),
                    || capture(Some(&app), &config, mode, &mut capture_state),
                )?;
                frame_time += timing.frame;
                resize_time += timing.resize;
                if last_projection.as_ref() != Some(&projection) {
                    focus.clear();
                    last_projection = Some(projection.clone());
                }
                timer.mark("capture");
                let bypass = matches!(input, ScanInput::Coordinates { .. });
                let areas = OverlayAreas::project(&config["areas"], &projection);
                let (mut payload, image) = match input {
                    ScanInput::Coordinates { layout, baseline } => {
                        focus.clear();
                        (layout, baseline)
                    }
                    ScanInput::Frame(image) => {
                        tries += 1;
                        let use_focus = flag(&config, "adaptive_ocr_retries", false)
                            && !flag(&config, "text_appears_instantly", false)
                            && request["manual"] != true
                            && local_engine(engine);
                        if !use_focus {
                            focus.clear();
                        }
                        let mut lines = recognize_frame(
                            &image,
                            reference,
                            use_focus.then_some(&mut focus),
                            captured_at.duration_since(clock).as_secs_f64(),
                            |input| {
                                if cancelled() {
                                    return Err("Scan cancelled".into());
                                }
                                let start = Instant::now();
                                last_ocr_use = start;
                                let result = engines
                                    .as_mut()
                                    .unwrap()
                                    .1
                                    .recognize_frame(&preprocess.apply(input), engine, language)
                                    .map(|r| r.lines)
                                    .map_err(|e| format!("{e:#}"));
                                ocr_time += start.elapsed();
                                result
                            },
                        )?;
                        correction.apply(&mut lines, reference);
                        areas.filter(&mut lines);
                        // A full overlay scan supplements the incoming text with the
                        // rest of the screen. Prefer the sender's boxes where they overlap.
                        if coordinate_source.is_none()
                            && coordinates_match_target(&config, &request)
                        {
                            if let Some(mut supplied) = pipeline::precomputed(supplied, &projection) {
                                areas.filter(&mut supplied);
                                lines
                                    .retain(|l| !supplied.iter().any(|s| pipeline::overlaps(l, s)));
                                lines.extend(supplied);
                            }
                        }
                        (
                            pipeline::prepare(lines, language, &projection),
                            Some(image),
                        )
                    }
                };
                timer.mark("ocr");
                if cancelled() {
                    break;
                }
                let rows = payload["data"].as_array().unwrap();
                let box_count = rows.len();
                let text = rows
                    .iter()
                    .filter_map(|l| l["text"].as_str())
                    .collect::<String>();
                let capture_seconds = captured_at.duration_since(clock).as_secs_f64();
                if learn {
                    hook_timing.observe(
                        &text,
                        captured_at.duration_since(requested_at).as_secs_f64(),
                    );
                }
                let step = retry.observe(&text, capture_seconds, clock.elapsed().as_secs_f64());
                let final_pass = bypass || step.finished;
                payload["is_final"] = json!(final_pass);
                payload["line_id"] = request["line_id"].clone();
                payload["latest_text"] = request["text"].clone();
                payload["source"] = if request["source"].is_string() {
                    request["source"].clone()
                } else if request["recovery"] == true {
                    json!("skip_recovery")
                } else {
                    Value::Null
                };
                if let Some(recycled) = recycled {
                    payload["is_sentence_recycled"] = json!(recycled);
                }
                mark_latest(&mut payload, request["text"].as_str().unwrap_or(""));
                payload["engine"] = if bypass && coordinate_source == Some("GSM OCR") {
                    request["ocr_engine"].clone()
                } else {
                    json!(engine)
                };
                timer.mark("grouping");
                let state = lock.lock().unwrap();
                if state.generation != generation || state.label != label {
                    break;
                }
                if final_pass && learn {
                    learned_delay.record(&hook_timing);
                }
                let grew = text != last_text
                    && !last_text.is_empty()
                    && normalized(&text).contains(&normalized(&last_text));
                let mut completed_summary = None;
                if !automatic
                    || grew
                    || !similar(&text, &last_text, number(&config, "periodic_ratio", 0.9))
                {
                    watch = image.as_ref().and_then(|image| Watch::arm(&mut payload, image, &projection, &config));
                    cached = Some(CachedResult::new(&payload, &projection));
                    if final_pass {
                        let total = requested_at.elapsed();
                        let total_ms = total.as_millis();
                        let (detail, simple) = if let Some(source) = coordinate_source.filter(|_| bypass) {
                            let message = format!("Overlay used {source} coordinates ({box_count} text boxes, total: {total_ms}ms)");
                            (message.clone(), message)
                        } else {
                            let source = request["source"].as_str().unwrap_or(if automatic {
                                "periodic"
                            } else if request["recovery"] == true {
                                "skip_recovery"
                            } else {
                                "none"
                            });
                            let backend = timing.backend;
                            let timing = if learn {
                                hook_timing.summary(initial_delay, learned_delay.delay)
                            } else {
                                "timing: not_applicable".into()
                            };
                            let ocr_ms = ocr_time.as_millis();
                            let queue_ms = queue_time.as_millis();
                            let frame_ms = frame_time.as_millis();
                            let resize_ms = resize_time.as_millis();
                            let other_ms = total
                                .saturating_sub(queue_time + frame_time + resize_time + ocr_time)
                                .as_millis();
                            (
                                format!("Overlay OCR complete: {engine} sent {box_count} text boxes (total: {total_ms}ms, queue: {queue_ms}ms, frame: {frame_ms}ms ({backend}), resize: {resize_ms}ms, OCR: {ocr_ms}ms, other: {other_ms}ms, tries: {tries}, source: {source}, {timing})"),
                                simple_ocr_summary(total_ms, ocr_ms, frame_ms, tries),
                            )
                        };
                        let detail = area_scan_summary(detail, areas.counts(), config["scene"].as_str().unwrap_or(""));
                        completed_summary = Some((detail, simple));
                    }
                    if crate::overlay_host::OverlayHost::is_unbacked_scan(&payload) &&
                        app.state::<Arc<crate::mining::MiningService>>().is_enabled() {
                        crate::text_intake::context::remember_overlay(&app,&config,&payload);
                    }
                    emit(&app, &label, payload);
                    last_text = text;
                }
                drop(state);
                if let Some((detail, simple)) = completed_summary {
                    crate::desktop_log::emit_rust_with_summary(
                        Some(&app), "overlay", "INFO", &detail, Some(&simple),
                    );
                }
                timer.mark("dispatch");
                if final_pass {
                    break;
                }
                if !wait_until(
                    &shared,
                    generation,
                    Instant::now() + Duration::from_secs_f64(step.delay),
                ) {
                    break;
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            watch = None;
            cached = None;
            let state = lock.lock().unwrap();
            if state.generation == generation && state.label == label && !state.closed {
                crate::desktop_log::error(&app, "overlay", &error);
                emit(
                    &app,
                    &label,
                    json!({"type":"word_coordinates","data":[],"native_layout":true,"blocks":[]}),
                );
                emit(
                    &app,
                    &label,
                    json!({"type":"native-overlay-error","error":error}),
                );
            }
            deadline = Instant::now() + Duration::from_secs(5);
        }
    }
}
fn normalized(text: &str) -> String {
    adaptive::normalize(text)
}
fn simple_ocr_summary(total_ms: u128, ocr_ms: u128, capture_ms: u128, tries: u32) -> String {
    format!("Overlay OCR | total {total_ms}ms | OCR {ocr_ms}ms | capture {capture_ms}ms | tries {tries}")
}
fn area_scan_summary(summary: String, (included, excluded): (usize, usize), scene: &str) -> String {
    if included == 0 && excluded == 0 { return summary; }
    format!("{summary}. Overlay OCR areas active for '{scene}' ({included} included, {excluded} excluded). If text is missing, check Edit overlay OCR areas in Overlay Settings.")
}
fn coordinates_match_target(config: &Value, request: &Value) -> bool {
    // Area Select captures the desktop, even when the game is fullscreen.
    if request["source"] == "screen_cropper" {
        return false;
    }
    // The Linux overlay can target an attached X11 window while main OCR
    // reads a portal stream whose selected window/display is undisclosed.
    if config["hook_window"] == true
        && request["source_instance"] == "gsm-native-ocr"
        && request["precomputed"]["coordinate_space"]["mode"] == "source_content"
    {
        return false;
    }
    ["line_scene", "ocr_scene"].iter().all(|k| {
        request[*k]
            .as_str()
            .is_none_or(|scene| config["scene"] == scene)
    })
}

fn direct_coordinate_source(config: &Value, request: &Value) -> Option<&'static str> {
    let supplied = &request["precomputed"];
    if !supplied.is_object() || !coordinates_match_target(config, request) {
        return None;
    }
    let producer = &supplied["producer"];
    if supplied["bypass_ocr"] == true
        && producer["kind"] == "engine-hook"
        && producer["version"] == 1
        && producer["integrationId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    {
        return Some("text-hook");
    }
    let ocr_source = matches!(
        request["source"].as_str(),
        Some("ocr" | "ocr_manual" | "manual" | "secondary" | "hotkey")
    );
    (ocr_source && flag(config, "reuse_ocr_positions", true)).then_some("GSM OCR")
}
fn wait_until(shared: &Arc<(Mutex<Inner>, Condvar)>, generation: u64, deadline: Instant) -> bool {
    let (lock, wake) = &**shared;
    let state = lock.lock().unwrap();
    let duration = deadline.saturating_duration_since(Instant::now());
    let (state, _) = wake
        .wait_timeout_while(state, duration, |s| {
            s.generation == generation && !s.closed && Instant::now() < deadline
        })
        .unwrap();
    state.generation == generation && !state.closed
}
fn scan_attempts(config: &Value, request: &Value) -> u32 {
    // OCR has already observed the displayed text, and explicit scans request
    // the current frame. Hook/unknown sources may still need time to reveal.
    // Waiting for agreement across two OCR engines otherwise spends the entire
    // typewriter budget on recognition differences or a vanished HUD label.
    if flag(config, "text_appears_instantly", false)
        || request["manual"] == true
        || matches!(
            request["source"].as_str(),
            Some("ocr" | "ocr_manual" | "screen_cropper" | "hotkey" | "manual" | "secondary")
        )
    {
        1
    } else {
        (request["retries"].as_u64().unwrap_or(5).min(8) + 1) as u32
    }
}

fn default_local_engine() -> &'static str {
    if cfg!(windows) { "oneocr" } else { "meikiocr" }
}

fn overlay_engine(config: &Value) -> &str {
    match config["settings"]["engine_v2"]
        .as_str()
        .unwrap_or(default_local_engine())
    {
        "vitaocr" => "mida_vocr",
        "lens" | "vocr_lens" => default_local_engine(),
        selected => selected,
    }
}

// Presence checks always use a local engine, even when the main reader is online.
fn presence_engine(config: &Value) -> &str {
    let selected = overlay_engine(config);
    if local_engine(selected) { selected } else { default_local_engine() }
}

fn local_engine(engine: &str) -> bool {
    matches!(
        engine,
        "oneocr" | "meikiocr" | "screenai" | "vitaocr" | "mida_vocr" | "alivetext"
    )
}
fn recognize_frame(
    image: &DynamicImage,
    reference: &str,
    mut focus: Option<&mut Focus>,
    now: f64,
    mut recognize: impl FnMut(&DynamicImage) -> Result<Vec<TextBox>, String>,
) -> Result<Vec<TextBox>, String> {
    let full = Region::full(image.dimensions());
    let learned = focus
        .as_deref()
        .and_then(|f| f.region(image.dimensions(), now));
    let mut region = learned.unwrap_or(full);
    let mut timer = gsm_overlay::timing::Timer::new("scan.ocr");
    timer.input(region.width(), region.height());
    let result = if region == full {
        recognize(image)
    } else {
        recognize(&region.image(image))
    };
    timer.mark(if region == full { "full" } else { "crop" });
    let mut lines = if learned.is_some()
        && (result.as_ref().is_err()
            || result
                .as_ref()
                .is_ok_and(|lines| Focus::needs_full(lines, reference, region, image.dimensions())))
    {
        region = full;
        timer.input(full.width(), full.height());
        let lines = recognize(image)?;
        timer.mark("reacquire");
        lines
    } else {
        result?
    };
    if region != full {
        for line in &mut lines {
            pipeline::remap_line(line, (region.left as f64, region.top as f64), (1., 1.));
        }
    }
    if let Some(focus) = focus.as_mut() {
        focus.observe(&lines, image.dimensions(), reference, now, region == full);
    }
    Ok(lines)
}
// Two missed checks confirm disappearance in roughly one second.
const PRESENCE_POLL_INTERVAL: Duration = Duration::from_millis(500);

struct CachedResult {
    payload: Value,
    projection: Projection,
}
impl CachedResult {
    fn new(payload: &Value, projection: &Projection) -> Self {
        Self {
            payload: payload.clone(),
            projection: projection.clone(),
        }
    }

    fn reproject(&mut self, projection: &Projection) -> bool {
        if self.projection == *projection
            || projection.capture[2..]
                .iter()
                .chain(&projection.monitor[2..])
                .any(|size| !size.is_finite() || *size <= 0.)
        {
            return false;
        }
        reproject_payload(&mut self.payload, &self.projection, projection);
        self.projection = projection.clone();
        true
    }
}

fn reproject_payload(payload: &mut Value, from: &Projection, to: &Projection) {
    fn remap_box(line: &mut Value, from: &Projection, to: &Projection) {
        if let Some(bounds) = line.get_mut("bounding_rect").and_then(Value::as_object_mut) {
            for (axis, keys) in [(0, ["x1", "x2", "x3", "x4"]), (1, ["y1", "y2", "y3", "y4"])] {
                for key in keys {
                    if let Some(value) = bounds.get(key).and_then(Value::as_f64) {
                        let relative = (value * from.monitor[axis + 2] + from.monitor[axis]
                            - from.capture[axis])
                            / from.capture[axis + 2];
                        bounds.insert(
                            key.into(),
                            json!(
                                (relative * to.capture[axis + 2] + to.capture[axis]
                                    - to.monitor[axis])
                                    / to.monitor[axis + 2]
                            ),
                        );
                    }
                }
            }
        }
        if let Some(words) = line.get_mut("words").and_then(Value::as_array_mut) {
            for word in words {
                remap_box(word, from, to);
            }
        }
    }
    if let Some(lines) = payload["data"].as_array_mut() {
        for line in lines {
            remap_box(line, from, to);
        }
    }
    payload["coordinates_only"] = json!(true);
}

struct Watch {
    presence: Presence,
    projection: Projection,
    payload: Value,
    deadline: Instant,
    failures: u8,
    stopped: bool,
}
impl Watch {
    fn reproject(&mut self, projection: &Projection) -> bool {
        // A translation leaves the image and presence signatures unchanged.
        // Resizes still need visual/OCR validation in the presence check.
        if self.projection == *projection
            || self.projection.capture[2..] != projection.capture[2..]
            || self.projection.image_size != projection.image_size
        {
            return false;
        }
        reproject_payload(&mut self.payload, &self.projection, projection);
        self.projection = projection.clone();
        true
    }

    fn enabled(config: &Value) -> bool {
        config["browser_source"] != true
            && flag(config, "last_sent_ocr_presence_check", false)
            && (flag(config, "last_sent_ocr_presence_remove_notation", true)
                || flag(config, "last_sent_ocr_presence_invalidate_lookups", true))
    }

    fn arm(payload: &mut Value, image: &DynamicImage, p: &Projection, config: &Value) -> Option<Self> {
        if !Self::enabled(config) {
            return None;
        }
        let lines = payload_lines(payload, p);
        let presence = Presence::new(image, lines)?;
        payload["presence_id"] = json!(uuid::Uuid::new_v4().to_string());
        Some(Self {
            presence,
            projection: p.clone(),
            payload: payload.clone(),
            deadline: Instant::now() + PRESENCE_POLL_INTERVAL,
            failures: 0,
            stopped: false,
        })
    }
}
fn payload_lines(payload: &Value, p: &Projection) -> Vec<TextBox> {
    let mut lines: Vec<_> = payload["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(pipeline::from_legacy)
        .collect();
    let sx = p.image_size.0 as f64 / p.capture[2];
    let sy = p.image_size.1 as f64 / p.capture[3];
    for line in &mut lines {
        pipeline::remap_line(
            line,
            (
                (p.monitor[0] - p.capture[0]) * sx,
                (p.monitor[1] - p.capture[1]) * sy,
            ),
            (p.monitor[2] * sx, p.monitor[3] * sy),
        );
    }
    lines
}
fn poll_watch(
    app: &tauri::AppHandle,
    watch: &mut Watch,
    config: &Value,
    capture_state: &mut Capture,
    engines: &mut Option<(PathBuf, Engines)>,
    thread_policy: Option<&ThreadPolicy>,
    preprocess_images: bool,
) -> Result<(Vec<Value>, bool), String> {
    watch.deadline = Instant::now() + PRESENCE_POLL_INTERVAL;
    let preprocess = Preprocess::for_engine(presence_engine(config), preprocess_images);
    let (image, projection, _) = capture(Some(app), config, CaptureMode::Scan(preprocess), capture_state)?;
    let mut ran_ocr = false;
    let events = check_watch(
        watch,
        config,
        &image,
        &projection,
        |input, engine, language| {
            ran_ocr = true;
            let profile = PathBuf::from(
                config["profile"]
                    .as_str()
                    .ok_or("Overlay profile is unavailable")?,
            );
            if engines.as_ref().is_none_or(|(p, _)| p != &profile) {
                *engines = Some((
                    profile.clone(),
                    Engines::with_thread_policy(&profile, thread_policy.cloned().unwrap_or_default()),
                ));
            }
            engines
                .as_mut()
                .unwrap()
                .1
                .recognize_frame(&preprocess.apply(input), engine, language)
                .map(|r| r.lines)
                .map_err(|e| format!("{e:#}"))
        },
    )?;
    Ok((events, ran_ocr))
}

fn check_watch(
    watch: &mut Watch,
    config: &Value,
    image: &DynamicImage,
    projection: &Projection,
    mut recognize: impl FnMut(&DynamicImage, &str, &str) -> Result<Vec<TextBox>, String>,
) -> Result<Vec<Value>, String> {
    let mut timer = gsm_overlay::timing::Timer::new("presence");
    let reprojected = watch.reproject(projection);
    let geometry_changed = *projection != watch.projection;
    let was_invalidated = watch.presence.invalidated();
    let decision = if geometry_changed {
        Decision::Confirm
    } else {
        watch.presence.observe(image)
    };
    timer.mark("visual");
    match decision {
        Decision::Unchanged => Ok(if reprojected && !was_invalidated {
            vec![watch.payload.clone()]
        } else {
            Vec::new()
        }),
        Decision::Restore => Ok(vec![
            json!({"type":"ocr_text_revalidated","presence_id":watch.payload["presence_id"],"payload":watch.payload}),
        ]),
        Decision::Confirm => {
            let engine = presence_engine(config);
            let language = config["language"].as_str().unwrap_or("ja");
            let mut lines = recognize(image, engine, language).unwrap_or_default();
            OverlayAreas::project(&config["areas"], projection).filter(&mut lines);
            timer.mark("confirm_ocr");
            if let Some(lines) = presence::match_lines(&watch.presence.lines, &lines) {
                let mut payload = pipeline::prepare(
                    lines,
                    language,
                    projection,
                );
                for key in [
                    "presence_id",
                    "line_id",
                    "latest_text",
                    "engine",
                    "is_final",
                ] {
                    payload[key] = watch.payload[key].clone();
                }
                mark_latest(
                    &mut payload,
                    watch.payload["latest_text"].as_str().unwrap_or(""),
                );
                if let Some(presence) = Presence::new(image, payload_lines(&payload, projection)) {
                    watch.presence = presence;
                    watch.projection = projection.clone();
                    watch.payload = payload.clone();
                    return Ok(vec![if was_invalidated {
                        json!({"type":"ocr_text_revalidated","presence_id":payload["presence_id"],"payload":payload})
                    } else {
                        payload
                    }]);
                }
            }
            watch.presence.invalidate();
            // Without a matching text location after a resize, the old
            // pixel reference cannot safely restore coordinates. A new scan
            // will arm a fresh monitor instead of OCR polling indefinitely.
            watch.stopped = geometry_changed;
            Ok(vec![
                json!({"type":"ocr_text_invalidated","presence_id":watch.payload["presence_id"],
                "remove_notation":flag(config,"last_sent_ocr_presence_remove_notation",true),
                "invalidate_lookups":flag(config,"last_sent_ocr_presence_invalidate_lookups",true)}),
            ])
        }
    }
}
fn mark_latest(payload: &mut Value, text: &str) {
    let reference = normalized(text);
    if reference.is_empty() {
        return;
    }
    let lines = payload["data"].as_array().cloned().unwrap_or_default();
    if let Some(blocks) = payload["blocks"].as_array_mut() {
        for block in blocks {
            let text = lines
                .iter()
                .filter(|l| l["block_id"] == block["id"])
                .filter_map(|l| l["text"].as_str())
                .collect::<String>();
            block["isLatestLine"] =
                json!(normalized(&text).contains(&reference) || similar(&text, &reference, 0.8));
        }
    }
}
fn similar(a: &str, b: &str, threshold: f64) -> bool {
    if a == b {
        return true;
    }
    let (a, b) = (normalized(a), normalized(b));
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let metrics = gsm_overlay::text_matching::match_metrics(&a, &b, 1);
    2. * metrics.matched as f64 / (metrics.reference_len + metrics.candidate_len) as f64
        >= threshold.clamp(0., 1.)
}

#[derive(Clone, Copy)]
struct CaptureTiming {
    backend: &'static str,
    frame: Duration,
    resize: Duration,
}

enum ScanInput {
    Coordinates {
        layout: Value,
        baseline: Option<DynamicImage>,
    },
    Frame(DynamicImage),
}

fn scan_input(
    config: &Value,
    supplied: Option<&Value>,
    language: &str,
    geometry: impl FnOnce() -> Result<([f64; 4], [f64; 4]), String>,
    frame: impl FnOnce() -> Result<(DynamicImage, Projection, CaptureTiming), String>,
) -> Result<(ScanInput, Projection, CaptureTiming), String> {
    let layout = |p: &Projection| {
        let mut lines = pipeline::precomputed(supplied?, p)?;
        OverlayAreas::project(&config["areas"], p).filter(&mut lines);
        let all_outside = lines.is_empty();
        let payload = pipeline::prepare(
            lines,
            language,
            p,
        );
        (all_outside || !payload["data"].as_array()?.is_empty()).then_some(payload)
    };
    // A presence check needs an image to compare against later. Otherwise
    // live window bounds are enough to place the original recognition.
    if supplied.is_some() && !Watch::enabled(config) {
        if let Ok((monitor, capture)) = geometry() {
            let scale = number(config, "base_scale", 0.75).clamp(0.25, 1.);
            let projection = Projection {
                monitor,
                capture,
                image_size: (
                    (capture[2] * scale).max(1.) as u32,
                    (capture[3] * scale).max(1.) as u32,
                ),
            };
            if let Some(layout) = layout(&projection) {
                let timing = CaptureTiming {
                    backend: "coordinates",
                    frame: Duration::ZERO,
                    resize: Duration::ZERO,
                };
                return Ok((
                    ScanInput::Coordinates {
                        layout,
                        baseline: None,
                    },
                    projection,
                    timing,
                ));
            }
        }
    }
    let (image, projection, timing) = frame()?;
    let input = match layout(&projection) {
        Some(layout) => ScanInput::Coordinates {
            layout,
            baseline: Some(image),
        },
        None => ScanInput::Frame(image),
    };
    Ok((input, projection, timing))
}

#[derive(Clone, Copy)]
enum CaptureMode {
    Background,
    Editor,
    Scan(Preprocess),
}

impl CaptureMode {
    fn preprocess(self) -> Preprocess {
        match self {
            Self::Scan(mode) => mode,
            Self::Background | Self::Editor => Preprocess::Original,
        }
    }

    // Convert directly from the shared WGC/OBS buffer, before resize and masks.
    fn shared_pixels(self, image: Arc<DynamicImage>) -> Arc<DynamicImage> {
        match image
            .as_rgba8()
            .and_then(|rgba| self.preprocess().capture_gray(rgba))
        {
            Some(gray) => Arc::new(gray.into()),
            None => image,
        }
    }
}

fn capture(
    app: Option<&tauri::AppHandle>,
    config: &Value,
    mode: CaptureMode,
    state: &mut Capture,
) -> Result<(DynamicImage, Projection, CaptureTiming), String> {
    let background = matches!(mode, CaptureMode::Background);
    capture_frame(
        config,
        mode,
        || {
            if !background {
                if let Some(obs) = app.and_then(|a| a.try_state::<crate::obs::Obs>()).filter(|o| o.native_enabled()) {
                    let image = obs.native_scan_pixels(
                        config["scene"].as_str().unwrap_or(""),
                        false,
                        mode.preprocess().gray_mode(),
                        matches!(mode, CaptureMode::Scan(_)),
                        state,
                    )?;
                    let rect = [0.,0.,f64::from(image.width()),f64::from(image.height())];
                    let (monitor, bounds) = gsm_capture::source_projection(config).unwrap_or((rect,rect));
                    return Ok((image, monitor, bounds));
                }
            }
            #[cfg(windows)]
            if let Some(gray) = mode.preprocess().gray_mode() {
                let monitor = gsm_capture::monitor_projection(config)?;
                let (image, bounds) = match config["target_id"].as_u64() {
                    Some(id) => state.window_gray_shared(id, gray)?,
                    None => (state.monitor_gray_shared(monitor, gray)?, monitor),
                };
                return Ok((image, monitor, bounds));
            }
            let (image, monitor, bounds) = gsm_capture::capture_shared(config, background, state)?;
            Ok((mode.shared_pixels(image), monitor, bounds))
        },
        |source| {
            // The portal may be sharing a whole display. Its fallback frame
            // retains its own projection even if the hooked game window closed.
            let (monitor, bounds) = if config["hook_window"] == true {
                let monitor = gsm_capture::monitor_projection(config)?;
                (monitor, monitor)
            } else {
                gsm_capture::source_projection(config)?
            };
            let image = OBS_CAPTURE.with(|c| c.borrow_mut().grab(&config["obs"], source))?;
            Ok((mode.shared_pixels(image), monitor, bounds))
        },
    )
}

type SourceFrame = (Arc<DynamicImage>, [f64; 4], [f64; 4]);

fn capture_frame(
    config: &Value,
    mode: CaptureMode,
    grab_native: impl FnOnce() -> Result<SourceFrame, String>,
    grab_obs: impl FnOnce(&str) -> Result<SourceFrame, String>,
) -> Result<(DynamicImage, Projection, CaptureTiming), String> {
    let started_at = Instant::now();
    let mut timer = gsm_overlay::timing::Timer::new("capture");
    let background = matches!(mode, CaptureMode::Background);
    let obs_source = config["obs_source"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| config["source_name"].as_str())
        .filter(|s| !s.is_empty() && !background && config["obs"].is_object());
    let ((image, bounds, capture), backend) = match obs_source {
        Some(source) if config["capture_kind"] == "obs" => (grab_obs(source)?, "OBS"),
        Some(source) => match grab_native() {
            Ok(frame) => (frame, "native"),
            Err(native) => (grab_obs(source).map_err(|obs| {
                format!("Native capture: {native}. OBS fallback: {obs}")
            })?, "OBS fallback"),
        },
        None => (grab_native()?, "native"),
    };
    let scale = if background {
        1.
    } else {
        number(config, "base_scale", 0.75).clamp(0.25, 1.)
    };
    let frame = started_at.elapsed();
    timer.mark("frame");
    let resize_started = Instant::now();
    let mut image = if scale >= 1. {
        Arc::unwrap_or_clone(image)
    } else {
        gsm_capture::scale_ocr_input(std::borrow::Cow::Borrowed(&image), scale).into_owned()
    };
    let resize = resize_started.elapsed();
    let projection = Projection {
        monitor: bounds,
        capture,
        image_size: image.dimensions(),
    };
    timer.mark("resize");
    if matches!(mode, CaptureMode::Scan(_)) {
        OverlayAreas::project(&config["areas"], &projection).mask_frame(&mut image);
    }
    Ok((image, projection, CaptureTiming { backend, frame, resize }))
}

#[cfg(windows)]
fn cursor() -> Option<(i32, i32)> {
    use windows::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
    let mut point = POINT::default();
    unsafe {
        GetCursorPos(&mut point).ok()?;
    }
    Some((point.x, point.y))
}
#[cfg(not(windows))]
fn cursor() -> Option<(i32, i32)> {
    None
}
#[cfg(windows)]
fn cursor_over_target(config: &Value, point: (i32, i32)) -> bool {
    use windows::Win32::{
        Foundation::{HWND, RECT},
        UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindow, IsWindowVisible},
    };
    let Some(id) = config["target_id"].as_u64() else {
        return false;
    };
    if id == 0 {
        return false;
    }
    let hwnd = HWND(id as usize as *mut _);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool()
            || !IsWindowVisible(hwnd).as_bool()
            || IsIconic(hwnd).as_bool()
        {
            return false;
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return false;
        }
        point.0 >= rect.left
            && point.1 >= rect.top
            && point.0 < rect.right
            && point.1 < rect.bottom
    }
}

#[cfg(not(windows))]
fn cursor_over_target(config: &Value, point: (i32, i32)) -> bool {
    let Some(id) = config["target_id"].as_u64() else {
        return false;
    };
    xcap::Window::all()
        .ok()
        .into_iter()
        .flatten()
        .find(|w| w.id().ok().map(u64::from) == Some(id))
        .is_some_and(|w| {
            let (Ok(x), Ok(y), Ok(width), Ok(height)) = (w.x(), w.y(), w.width(), w.height())
            else {
                return false;
            };
            point.0 >= x
                && point.1 >= y
                && point.0 < x + width as i32
                && point.1 < y + height as i32
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_scale_applies_to_both_backends_and_preserves_desktop_geometry() {
        let monitor = [-1920., 0., 1920., 1080.];
        let bounds = [-1800., 200., 80., 40.];
        let frame = || (Arc::new(DynamicImage::new_rgba8(80, 40)), monitor, bounds);
        for (backend, native_available, background, expected, expected_backend) in [
            ("window", true, false, (40, 20), "native"),
            ("obs", true, false, (40, 20), "OBS"),
            ("window", false, false, (40, 20), "OBS fallback"),
            ("obs", true, true, (80, 40), "native"),
        ] {
            let config = json!({"source_name":"game","capture_kind":backend,"obs":{},
                "settings":{"base_scale":0.5,"ocr_full_screen_instead_of_obs":true}});
            let (image, projection, timing) = capture_frame(
                &config,
                if background { CaptureMode::Background } else { CaptureMode::Scan(Preprocess::Original) },
                || native_available.then(frame).ok_or_else(|| "WGC unavailable".into()),
                |source| {
                    assert_eq!(source, "game");
                    Ok(frame())
                },
            ).unwrap();
            assert_eq!(timing.backend, expected_backend);
            assert_eq!(image.dimensions(), expected);
            assert_eq!(projection.image_size, expected);
            assert_eq!(projection.monitor, monitor);
            assert_eq!(projection.capture, bounds);
        }
    }

    #[test]
    fn overlay_converts_before_scaling_and_preserves_gray_through_masks_and_focus() {
        let source = Arc::new(DynamicImage::from(RgbaImage::from_fn(80, 40, |x, y| {
            image::Rgba([(x * 13) as u8, (y * 17) as u8, (x * y) as u8, 255])
        })));
        let rect = [0., 0., 80., 40.];
        let config = json!({"settings":{"base_scale":0.5}, "obs":{}, "source_name":"game",
            "areas":{"rectangles":[{"coordinates":[0.,0.,0.25,1.],"is_excluded":true}]}});
        for engine in ["screenai", "oneocr", "meikiocr", "vitaocr", "glens"] {
            let preprocess = Preprocess::for_engine(engine, true);
            let mode = CaptureMode::Scan(preprocess);
            let raw = preprocess.gray_mode().unwrap().convert(source.as_bytes());
            let gray = image::GrayImage::from_raw(80, 40, raw).unwrap();
            let mut expected = gsm_capture::scale_for_ocr(gray.clone().into(), 0.5);
            for row in expected.as_mut_luma8().unwrap().as_mut().chunks_exact_mut(40) {
                row[..10].fill(0);
            }
            for native in [true, false] {
                let (frame, projection, _) = capture_frame(
                    &config,
                    mode,
                    || {
                        native
                            .then(|| (Arc::new(gray.clone().into()), rect, rect))
                            .ok_or("no source".into())
                    },
                    |_| Ok((mode.shared_pixels(source.clone()), rect, rect)),
                ).unwrap();
                assert_eq!(frame, expected, "{engine}, native {native}");
                assert_eq!(projection.image_size, (40, 20));
                let crop = Region::from_bounds([10., 0., 30., 18.], frame.dimensions()).unwrap().image(&frame);
                let input = preprocess.apply(&crop);
                let plane = crop.as_luma8().unwrap();
                if engine == "meikiocr" {
                    assert_eq!(input.as_luma8().unwrap(), &image::imageops::unsharpen(plane, 1., 3));
                } else {
                    assert!(matches!(input, std::borrow::Cow::Borrowed(_)));
                }
            }
        }
        for mode in [
            CaptureMode::Background,
            CaptureMode::Editor,
            CaptureMode::Scan(Preprocess::for_engine("screenai", false)),
            CaptureMode::Scan(Preprocess::for_engine("mida_vocr", true)),
            CaptureMode::Scan(Preprocess::for_engine("bing", true)),
        ] {
            assert!(mode.preprocess().gray_mode().is_none());
            assert!(Arc::ptr_eq(&mode.shared_pixels(source.clone()), &source));
        }
    }

    #[test]
    fn usable_ocr_result_skips_capture_and_only_uses_pixels_for_presence() {
        let (image, p, _) = movement_fixture();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../GSM_Overlay/tests/fixtures/wrapped-dialogue-oneocr.json"
        ))
        .unwrap();
        let lines: Vec<_> = fixture["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|line| pipeline::from_legacy(line).unwrap())
            .collect();
        let coords = pipeline::ocr_coordinates(
            &lines,
            (2560, 1440),
            pipeline::CoordinateSpace::SourceContent,
        );
        let request =
            json!({"source":"ocr","ocr_engine":"oneocr","ocr_scene":"Game","precomputed":coords});
        let mut config = json!({"scene":"Game", "settings":{"base_scale":0.5}});
        assert_eq!(direct_coordinate_source(&config, &request), Some("GSM OCR"));
        let (input, _, _) = scan_input(
            &config,
            Some(&coords),
            "ja",
            || Ok((p.monitor, p.capture)),
            || panic!("Valid OCR coordinates should not recapture the game"),
        )
        .unwrap();
        let ScanInput::Coordinates {
            layout,
            baseline: None,
        } = input
        else {
            panic!("expected direct layout")
        };
        assert_eq!(layout["blocks"].as_array().unwrap().len(), 1);
        config["areas"] = json!({"rectangles":[{"coordinates":[0.,0.,1.,1.],"is_excluded":true}]});
        let (restricted, _, _) = scan_input(&config, Some(&coords), "ja", || Ok((p.monitor, p.capture)),
            || panic!("An intentionally empty overlay must not trigger a second OCR pass")).unwrap();
        assert!(matches!(restricted, ScanInput::Coordinates { layout, .. } if layout["data"] == json!([])));
        config["areas"] = Value::Null;
        config["settings"]["last_sent_ocr_presence_check"] = json!(true);
        let frame = || {
            Ok((
                image.clone(),
                p.clone(),
                CaptureTiming {
                    backend: "test",
                    frame: Duration::ZERO,
                    resize: Duration::ZERO,
                },
            ))
        };
        let (input, _, _) = scan_input(
            &config,
            Some(&coords),
            "ja",
            || panic!("presence requires a frame"),
            frame,
        )
        .unwrap();
        let ScanInput::Coordinates {
            layout: watched,
            baseline: Some(_),
        } = input
        else {
            panic!("expected presence baseline")
        };
        assert_eq!(watched, layout);

        config["settings"]["last_sent_ocr_presence_check"] = json!(false);
        for invalid in [
            Value::Null,
            json!({}),
            {
                let mut empty = coords.clone();
                empty["lines"] = json!([]);
                empty
            },
            {
                let mut wrong = coords.clone();
                wrong["coordinate_space"]["mode"] = json!("unknown");
                wrong
            },
            {
                let mut bad = coords.clone();
                bad["lines"][0]["bounding_rect"]["y1"] = Value::Null;
                bad
            },
        ] {
            let (input, _, _) = scan_input(
                &config,
                Some(&invalid),
                "ja",
                || Ok((p.monitor, p.capture)),
                frame,
            )
            .unwrap();
            assert!(matches!(input, ScanInput::Frame(_)));
        }
    }

    #[test]
    fn simple_ocr_log_only_shows_scan_timings_and_attempts() {
        assert_eq!(
            simple_ocr_summary(43, 36, 3, 2),
            "Overlay OCR | total 43ms | OCR 36ms | capture 3ms | tries 2"
        );
    }

    #[test]
    fn scan_log_only_mentions_areas_when_rectangles_are_active() {
        assert_eq!(area_scan_summary("scan".into(), (0, 0), "Game"), "scan");
        for counts in [(1, 0), (0, 1)] {
            let log = area_scan_summary("scan".into(), counts, "Game");
            assert!(log.contains("Game") && log.contains("If text is missing") && log.contains("Edit overlay OCR areas"));
        }
    }

    #[test]
    fn area_select_coordinates_are_ineligible_for_bypass_and_scan_merging() {
        let request = json!({
            "source": "screen_cropper", "source_instance": "gsm-native-ocr",
            "line_scene": "Game", "ocr_scene": "Game",
            "precomputed": {"coordinate_space": {"mode": "absolute_screen"}}
        });
        for reuse in [true, false] {
            let config = json!({"scene":"Game","settings":{"reuse_ocr_positions":reuse}});
            assert!(!coordinates_match_target(&config, &request));
            assert_eq!(direct_coordinate_source(&config, &request), None);
        }
    }

    #[test]
    fn direct_coordinates_respect_profiles_scene_changes_and_hook_provenance() {
        let config = json!({"scene":"Game","settings":{"reuse_ocr_positions":false}});
        let mut request = json!({"source":"ocr","ocr_scene":"Game","precomputed":{}});
        let upgraded = json!({"scene":"Game","settings":{"use_ocr_result_v2":false}});
        assert_eq!(direct_coordinate_source(&upgraded, &request), Some("GSM OCR"));
        assert_eq!(direct_coordinate_source(&config, &request), None);
        assert_eq!(
            direct_coordinate_source(&json!({"scene":"Other"}), &request),
            None
        );
        request["source"] = json!("texthook");
        request["precomputed"]["bypass_ocr"] = json!(true);
        assert_eq!(direct_coordinate_source(&config, &request), None);
        request["precomputed"]["producer"] =
            json!({"kind":"engine-hook","version":1,"integrationId":"fixture"});
        assert_eq!(
            direct_coordinate_source(&config, &request),
            Some("text-hook")
        );
    }

    #[test]
    fn ocr_and_manual_scans_finish_without_waiting_for_reference_agreement() {
        for adaptive in [false, true] {
            let config = json!({"settings":{"adaptive_ocr_retries":adaptive}});
            for source in ["ocr", "ocr_manual", "screen_cropper", "hotkey", "manual", "secondary"] {
                let request = json!({"source":source,"text":"女神の祝福","retries":5});
                for text in ["女神の祝福", "女神の祝複", "", "別のメニュー"] {
                    let mut retry = Retry::new("女神の祝福", scan_attempts(&config, &request), adaptive);
                    assert!(retry.observe(text, 0., 0.1).finished, "{source}: {text:?}");
                }
            }
        }
    }

    #[test]
    fn hooked_dialogue_keeps_its_reveal_budget() {
        for source in ["texthook", "hooker"] {
            let request = json!({"source":source,"retries":5});
            let mut retry = Retry::new("日本語", scan_attempts(&json!({}), &request), true);
            assert!(!retry.observe("日", 0., 0.1).finished);
            assert!(!retry.observe("日本", 0.3, 0.4).finished);
            assert!(retry.observe("日本語", 1., 1.1).finished);
        }
        assert_eq!(scan_attempts(&json!({}), &json!({"retries":0})), 1);
    }

    fn movement_fixture() -> (DynamicImage, Projection, Value) {
        let image = RgbaImage::from_fn(400, 200, |x, y| {
            let v = if (20..100).contains(&x) && (40..70).contains(&y) && (x % 12 < 4 || y % 12 < 3)
            {
                240
            } else {
                30
            };
            image::Rgba([v, v, v, 255])
        });
        let p = Projection {
            monitor: [-1920., 0., 1920., 1080.],
            capture: [-1800., 100., 800., 400.],
            image_size: image.dimensions(),
        };
        let line = TextBox {
            text: "日本語".into(),
            bounds: [20., 40., 100., 70.],
            words: vec![TextBox {
                text: "日".into(),
                bounds: [20., 40., 40., 70.],
                ..Default::default()
            }],
            ..Default::default()
        };
        let mut payload = pipeline::prepare(vec![line], "ja", &p);
        payload["is_final"] = json!(true);
        payload["line_id"] = json!("hook-line");
        payload["latest_text"] = json!("日本語");
        payload["is_sentence_recycled"] = json!(true);
        payload["engine"] = json!("meikiocr");
        (image.into(), p, payload)
    }

    #[test]
    fn browser_capture_never_arms_presence_monitoring() {
        let (image, p, mut payload) = movement_fixture();
        let config = json!({"browser_source":true,"settings":{"last_sent_ocr_presence_check":true}});
        assert!(Watch::arm(&mut payload, &image, &p, &config).is_none());
        assert!(payload.get("presence_id").is_none());
    }

    #[test]
    fn cached_coordinates_follow_moves_and_resizes_without_presence_monitoring() {
        let (image, p, mut payload) = movement_fixture();
        assert!(Watch::arm(&mut payload, &image, &p, &json!({})).is_none());
        let mut cached = CachedResult::new(&payload, &p);
        let mut moved = Projection {
            monitor: [0., -1080., 2560., 1440.],
            capture: [200., -800., 800., 400.],
            image_size: p.image_size,
        };
        assert!(cached.reproject(&moved));
        let close = |actual: &Value, expected: f64| {
            assert!((actual.as_f64().unwrap() - expected).abs() < 1e-10);
        };
        close(
            &cached.payload["data"][0]["bounding_rect"]["x1"],
            240. / 2560.,
        );
        close(
            &cached.payload["data"][0]["bounding_rect"]["y1"],
            360. / 1440.,
        );
        close(
            &cached.payload["data"][0]["words"][0]["bounding_rect"]["x2"],
            280. / 2560.,
        );
        assert!(cached.payload.get("scan_summary").is_none());
        assert_eq!(cached.payload["coordinates_only"], true);
        for key in [
            "blocks",
            "is_final",
            "line_id",
            "latest_text",
            "is_sentence_recycled",
            "engine",
        ] {
            assert_eq!(cached.payload[key], payload[key]);
        }
        assert!(!cached.reproject(&moved));
        let mut empty = moved.clone();
        empty.capture[2] = 0.;
        assert!(!cached.reproject(&empty));
        moved.capture[2] *= 2.;
        moved.capture[3] *= 2.;
        assert!(cached.reproject(&moved));
        close(
            &cached.payload["data"][0]["bounding_rect"]["x1"],
            280. / 2560.,
        );
        close(
            &cached.payload["data"][0]["bounding_rect"]["y1"],
            440. / 1440.,
        );
        close(
            &cached.payload["data"][0]["words"][0]["bounding_rect"]["x2"],
            360. / 2560.,
        );
        assert!(cached.reproject(&p));
        close(
            &cached.payload["data"][0]["bounding_rect"]["x1"],
            payload["data"][0]["bounding_rect"]["x1"].as_f64().unwrap(),
        );
    }

    #[test]
    fn presence_moves_existing_boxes_without_calling_ocr() {
        let (image, mut p, mut payload) = movement_fixture();
        let image = image.grayscale();
        let config = json!({"settings":{"last_sent_ocr_presence_check":true}});
        let mut watch = Watch::arm(&mut payload, &image, &p, &config).unwrap();
        for _ in 0..20 {
            p.capture[0] += 10.;
            p.capture[1] += 5.;
            let events = check_watch(&mut watch, &config, &image, &p, |_, _, _| {
                panic!("Moving an unchanged image must not run OCR")
            })
            .unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["coordinates_only"], true);
            assert_eq!(events[0]["presence_id"], payload["presence_id"]);
            assert_eq!(watch.projection, p);
        }
        let events = check_watch(&mut watch, &config, &image, &p, |_, _, _| {
            panic!("Unchanged image")
        })
        .unwrap();
        assert!(events.is_empty());
    }

    #[test]
    fn moving_invalidated_text_keeps_it_hidden_until_it_reappears() {
        let (image, mut p, mut payload) = movement_fixture();
        let config = json!({"settings":{"last_sent_ocr_presence_check":true}});
        let mut watch = Watch::arm(&mut payload, &image, &p, &config).unwrap();
        watch.presence.invalidate();
        p.capture[0] += 100.;
        let blank = RgbaImage::from_pixel(400, 200, image::Rgba([30, 30, 30, 255])).into();
        assert!(
            check_watch(&mut watch, &config, &blank, &p, |_, _, _| panic!(
                "Still missing"
            ))
            .unwrap()
            .is_empty()
        );
        let events = check_watch(&mut watch, &config, &image, &p, |_, _, _| {
            panic!("Restored visually")
        })
        .unwrap();
        assert_eq!(events[0]["type"], "ocr_text_revalidated");
        assert_eq!(events[0]["payload"]["coordinates_only"], true);
        assert_eq!(watch.projection, p);
    }

    #[test]
    fn presence_still_checks_changed_text_and_resized_captures() {
        let (image, mut p, mut payload) = movement_fixture();
        let config = json!({"settings":{"last_sent_ocr_presence_check":true}});
        let mut watch = Watch::arm(&mut payload, &image, &p, &config).unwrap();
        let blank = RgbaImage::from_pixel(400, 200, image::Rgba([30, 30, 30, 255])).into();
        assert!(
            check_watch(&mut watch, &config, &blank, &p, |_, _, _| panic!(
                "First miss"
            ))
            .unwrap()
            .is_empty()
        );
        let mut calls = 0;
        let events = check_watch(&mut watch, &config, &blank, &p, |_, _, _| {
            calls += 1;
            Ok(vec![])
        })
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(events[0]["type"], "ocr_text_invalidated");
        let mut watch = Watch::arm(&mut payload, &image, &p, &config).unwrap();
        p.capture[2] *= 2.;
        assert!(!watch.reproject(&p));
        check_watch(&mut watch, &config, &image, &p, |_, _, _| {
            calls += 1;
            Ok(vec![])
        })
        .unwrap();
        assert_eq!(calls, 2);
        assert!(watch.stopped);
    }

    #[test]
    fn empty_focus_crop_reacquires_on_the_same_frame() {
        let image = DynamicImage::from(image::GrayImage::from_pixel(1000, 600, image::Luma([31])));
        let old = TextBox {
            text: "日本語の文章".into(),
            bounds: [100., 440., 350., 490.],
            ..Default::default()
        };
        let moved = TextBox {
            bounds: [100., 40., 350., 90.],
            ..old.clone()
        };
        let mut focus = Focus::default();
        focus.observe(&[old], image.dimensions(), "日本語の文章", 0., true);
        let mut calls = 0;
        let lines = recognize_frame(
            &image,
            "日本語の文章",
            Some(&mut focus),
            0.1,
            |input| {
                calls += 1;
                if calls == 1 {
                    assert!(input.as_luma8().is_some());
                    assert!(input.height() < 600);
                    Ok(vec![])
                } else {
                    assert_eq!(input.dimensions(), image.dimensions());
                    assert_eq!(input.get_pixel(500, 100), image.get_pixel(500, 100));
                    Ok(vec![moved.clone()])
                }
            },
        )
        .unwrap();
        assert_eq!(calls, 2);
        assert_eq!(lines[0].bounds, moved.bounds);
        assert!(focus.region(image.dimensions(), 0.2).unwrap().top < 100);
    }
    #[test]
    fn a_new_scan_interrupts_a_learned_delay() {
        let actor = actor();
        let generation = actor.command("overlay", json!({"action":"scan"})).unwrap()["generation"]
            .as_u64()
            .unwrap();
        let shared = actor.0.clone();
        let worker = std::thread::spawn(move || {
            wait_until(
                &shared,
                generation,
                Instant::now() + Duration::from_secs(10),
            )
        });
        actor.command("overlay", json!({"action":"scan"})).unwrap();
        assert!(!worker.join().unwrap());
    }
    /// Use the same static fixture as the replay pipe test, with in-process WGC.
    #[cfg(windows)]
    #[test]
    #[ignore = "Requires the window created by scripts/benchmark-native-ocr-pipe.mjs"]
    fn native_ocr_pipe_benchmark_overlay() {
        let fixture: Value =
            serde_json::from_str(&std::env::var("GSM_OCR_PIPE_BENCH").unwrap()).unwrap();
        let mut config = json!({"target_id":fixture["hwnd"].as_u64().unwrap(),
            "settings":{"monitor_to_capture":0, "base_scale":1.0}});
        let mut state = Capture::default();
        let (original, _, _) = capture(None, &config, CaptureMode::Editor, &mut state).unwrap();
        assert_eq!(original.dimensions(), (1920, 1080));
        config["settings"]["base_scale"] = json!(0.75);
        for (label, preprocess) in [
            ("BT.601", Preprocess::Bt601),
            ("Grayscale", Preprocess::Grayscale),
        ] {
            let expected = gsm_capture::scale_for_ocr(
                preprocess.capture_gray(original.as_rgba8().unwrap()).unwrap().into(),
                0.75,
            );
            let mut times = [Vec::new(), Vec::new()];
            let gpu = gsm_capture::gpu_gray_readbacks();
            for n in 0..=20 {
                for early in [n % 2 == 0, n % 2 != 0] {
                    let mode = CaptureMode::Scan(if early { preprocess } else { Preprocess::Original });
                    let start = Instant::now();
                    let (frame, projection, _) = capture(None, &config, mode, &mut state).unwrap();
                    let input = preprocess.apply(&frame);
                    let ms = start.elapsed().as_secs_f64() * 1000.;
                    assert_eq!(projection.image_size, (1440, 810));
                    assert_eq!(frame.as_luma8().is_some(), early);
                    if early {
                        assert!(input.as_ref() == &expected, "early capture pixels changed");
                    }
                    if n > 0 {
                        times[early as usize].push(ms);
                    }
                }
            }
            assert!(gsm_capture::gpu_gray_readbacks() > gpu, "overlay fell back to CPU");
            let [late, early] = times.map(|mut samples| {
                samples.sort_by(f64::total_cmp);
                (samples[9] + samples[10]) / 2.
            });
            println!("OVERLAY_CAPTURE {label} late_ms={late:.2} early_ms={early:.2}");
        }
    }

    /// Run explicitly against the separate fixture window, never in normal tests.
    #[test]
    #[ignore]
    fn benchmark_overlay_stages() {
        let config: Value = serde_json::from_slice(
            &std::fs::read(
                std::env::var("GSM_OVERLAY_BENCH_CONFIG").expect("Set GSM_OVERLAY_BENCH_CONFIG"),
            )
            .unwrap(),
        )
        .unwrap();
        let mut engines = Engines::new(std::path::Path::new(config["profile"].as_str().unwrap()));
        let mut capture_state = Capture::default();
        for sample in 0..10 {
            let start = Instant::now();
            let (image, projection, timing) =
                capture(None, &config, CaptureMode::Scan(Preprocess::Original), &mut capture_state).unwrap();
            let captured = Instant::now();
            let result = engines.recognize_frame(&image, "meikiocr", "ja").unwrap();
            let recognized = Instant::now();
            let payload = pipeline::prepare(result.lines, "ja", &projection);
            let grouped = Instant::now();
            println!(
                "BENCH {}",
                json!({"sample":sample,"capture_ms":captured.duration_since(start).as_secs_f64()*1000.,"frame_ms":timing.frame.as_secs_f64()*1000.,"resize_ms":timing.resize.as_secs_f64()*1000.,"ocr_ms":recognized.duration_since(captured).as_secs_f64()*1000.,"grouping_ms":grouped.duration_since(recognized).as_secs_f64()*1000.,"lines":payload["data"].as_array().unwrap().len(),"size":[image.width(),image.height()]})
            );
        }
        #[cfg(windows)]
        if let Some(control) = config["fixture_control"].as_str() {
            // A static screenshot cache would be fast but incorrect. Verify the
            // persistent session observes new pixels and recreates a resized pool.
            std::fs::write(control, r##"{"color":"#123456"}"##).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let (image, _, _) = capture(None, &config, CaptureMode::Scan(Preprocess::Original), &mut capture_state).unwrap();
                let pixel = image.get_pixel(image.width() - 30, image.height() - 30).0;
                if pixel[..3] == [0x12, 0x34, 0x56] {
                    break;
                }
                assert!(Instant::now() < deadline, "WGC must deliver fresh frames");
                std::thread::sleep(Duration::from_millis(20));
            }
            std::fs::write(control, r#"{"width":800,"height":440}"#).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let (image, _, _) = capture(None, &config, CaptureMode::Scan(Preprocess::Original), &mut capture_state).unwrap();
                if image.width() == 800 && image.height() == 440 {
                    break;
                }
                assert!(Instant::now() < deadline, "WGC must follow window resizing");
                std::thread::sleep(Duration::from_millis(20));
            }
            capture_state.clear();
            let (image, _, _) = capture(None, &config, CaptureMode::Scan(Preprocess::Original), &mut capture_state).unwrap();
            assert_eq!(
                image.dimensions(),
                (800, 440),
                "A released session can reopen"
            );
            let (image, projection, _) = capture(None, &config, CaptureMode::Background, &mut capture_state).unwrap();
            assert_eq!(image.width(), projection.monitor[2] as u32);
            assert_eq!(image.height(), projection.monitor[3] as u32);
            let (image, _, _) = capture(None, &config, CaptureMode::Scan(Preprocess::Original), &mut capture_state).unwrap();
            assert_eq!(
                image.dimensions(),
                (800, 440),
                "Switching targets replaces the capture session"
            );
            if let Some(stop) = config["fixture_stop"].as_str() {
                let id = config["target_id"].as_u64().unwrap();
                std::fs::write(stop, "stop").unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                while capture_state.window(id).is_ok() {
                    assert!(
                        Instant::now() < deadline,
                        "A closed target must not serve cached frames"
                    );
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            println!("WGC freshness, resize, reopen, target switch, and closure checks passed");
        }
    }
    #[test]
    fn stable_partial_typewriter_text_keeps_retrying_for_the_hooked_sentence() {
        let mut retry = Retry::new("日本語", 6, true);
        assert!(!retry.observe("日", 0., 0.1).finished);
        assert!(!retry.observe("日本", 0.2, 0.3).finished);
        assert!(!retry.observe("日本", 1.5, 1.6).finished);
        assert!(retry.observe("日本語", 1.7, 1.8).finished);
    }
    fn actor() -> Overlay {
        Overlay(Arc::new((Mutex::new(Inner::default()), Condvar::new())))
    }
    #[test]
    fn opening_or_reconfiguring_capture_waits_for_a_scan_trigger() {
        let actor = actor();
        for config in [
            json!({"available":true,"scene":"Game"}),
            json!({"available":true,"scene":"Game","settings":{"base_scale":0.75}}),
            json!({"available":false,"scene":"Game"}),
            json!({"available":true,"scene":"Game"}),
            json!({"available":true,"scene":"Other"}),
        ] {
            actor
                .command("overlay", json!({"action":"configure","config":config}))
                .unwrap();
            assert_eq!(
                actor.ready_for_line(config["scene"].as_str().unwrap()),
                available(&config)
            );
            let state = actor.0 .0.lock().unwrap();
            assert!(state.pending.is_none(), "Unexpected scan for {config}");
            assert!(state.requested_at.is_none());
        }
    }
    #[test]
    fn reconfiguring_capture_preserves_text_and_manual_requests() {
        for request in [
            json!({"action":"scan","line_scene":"Game","line_id":"1","text":"日本語","source":"texthook"}),
            json!({"action":"scan","manual":true,"source":"hotkey"}),
        ] {
            let actor = actor();
            actor.command("overlay", request.clone()).unwrap();
            actor
                .command("overlay", json!({"action":"configure","config":{"available":true,"scene":"Game"}}))
                .unwrap();
            assert_eq!(actor.0 .0.lock().unwrap().pending.as_ref(), Some(&request));
        }
    }
    #[test]
    fn latest_scan_wins_and_invalidates_inflight_work() {
        let actor = actor();
        let first = actor
            .command("overlay", json!({"action":"scan","text":"old"}))
            .unwrap();
        let second = actor
            .command("overlay", json!({"action":"scan","text":"new"}))
            .unwrap();
        assert!(second["generation"].as_u64() > first["generation"].as_u64());
        assert_eq!(
            actor.0 .0.lock().unwrap().pending.as_ref().unwrap()["text"],
            "new"
        );
    }
    #[test]
    fn heartbeat_does_not_cancel_a_scan_and_background_is_not_overwritten() {
        let actor = actor();
        let config = json!({"available":true});
        actor
            .command("overlay", json!({"action":"configure","config":config}))
            .unwrap();
        actor
            .command("overlay", json!({"action":"background"}))
            .unwrap();
        let scan = actor
            .command("overlay", json!({"action":"scan","text":"new"}))
            .unwrap();
        let heartbeat = actor
            .command("overlay", json!({"action":"configure","config":config}))
            .unwrap();
        assert_eq!(scan, heartbeat);
        let state = actor.0 .0.lock().unwrap();
        assert!(state.background.is_some());
        assert!(state.pending.is_some());
    }
    #[test]
    fn window_movement_does_not_queue_ocr_or_cancel_inflight_work() {
        let actor = actor();
        let config = json!({"available":true,"target_id":123});
        let initial = actor
            .command("overlay", json!({"action":"configure","config":config}))
            .unwrap();
        let moved = actor
            .command("overlay", json!({"action":"reproject","config":config}))
            .unwrap();
        assert_eq!(initial, moved);
        assert!(actor.0 .0.lock().unwrap().pending.is_none());

        let scan = actor
            .command("overlay", json!({"action":"scan","text":"new"}))
            .unwrap();
        let moved = actor
            .command("overlay", json!({"action":"reproject","config":config}))
            .unwrap();
        assert_eq!(scan, moved);
        assert_eq!(
            actor.0 .0.lock().unwrap().pending.as_ref().unwrap()["text"],
            "new"
        );
    }
    #[test]
    fn stop_cancels_pending_work_and_reopening_does_not_inherit_pause() {
        let actor = actor();
        actor
            .command("overlay", json!({"action":"pause","paused":true}))
            .unwrap();
        actor.command("overlay", json!({"action":"stop"})).unwrap();
        actor
            .command("new", json!({"action":"configure","config":{"available":true}}))
            .unwrap();
        let state = actor.0 .0.lock().unwrap();
        assert!(!state.paused);
        assert!(state.pending.is_none());
        assert_eq!(state.label, "new");
    }
    #[test]
    fn updating_thread_policy_does_not_reset_overlay_generation() {
        let actor = actor();
        let before = actor.0 .0.lock().unwrap().generation;
        let policy = ThreadPolicy {
            priority: gsm_overlay::scheduling::ThreadPriority::BelowNormal,
            cpu_parking: gsm_overlay::scheduling::CpuParkingMode::BackgroundCores,
            custom_cores: Vec::new(),
            onnx_threads: Some(2),
        };
        actor.set_ocr_settings(policy.clone(), true);
        let state = actor.0 .0.lock().unwrap();
        assert_eq!(state.generation, before);
        assert_eq!(state.thread_policy, policy);
        assert!(state.preprocess_images);
    }
    #[test]
    fn idle_worker_sleeps_until_control_or_the_next_active_deadline() {
        let mut state = Inner::default();
        let now = Instant::now();
        let periodic = now + Duration::from_millis(650);
        let presence = now + Duration::from_millis(35);
        assert_eq!(idle_wait(&state, now, periodic, None), None);
        state.label = "overlay".into();
        state.config = Arc::new(json!({"available":true,"settings":{"periodic":true}}));
        assert_eq!(
            idle_wait(&state, now, periodic, None),
            Some(Duration::from_millis(650))
        );
        assert_eq!(
            idle_wait(&state, now, periodic, Some(presence)),
            Some(Duration::from_millis(35))
        );
        state.moving = true;
        assert_eq!(
            idle_wait(&state, now, now, Some(now)),
            Some(Duration::from_secs(1))
        );
        state.moving = false;
        state.paused = true;
        assert_eq!(
            idle_wait(&state, now, now, Some(now)),
            Some(Duration::from_secs(1))
        );
        state.paused = false;
        Arc::make_mut(&mut state.config)["settings"]["periodic"] = json!(false);
        assert_eq!(
            idle_wait(&state, now, now, None),
            Some(Duration::from_secs(1))
        );
        assert_eq!(idle_wait(&state, now, now, Some(now)), Some(Duration::ZERO));
    }

    #[test]
    fn monitor_changes_only_copy_settings_for_actual_edits() {
        let mut config = Arc::new(json!({"settings":{"monitor_to_capture":0}}));
        let in_flight = config.clone();
        apply_monitor_settings(&mut config, Some(&json!({"monitor_to_capture":0})));
        assert!(Arc::ptr_eq(&config, &in_flight));
        apply_monitor_settings(&mut config, Some(&json!({"monitor_to_capture":1})));
        assert_eq!(in_flight["settings"]["monitor_to_capture"], 0);
        assert_eq!(config["settings"]["monitor_to_capture"], 1);
    }

    #[test]
    fn moving_freezes_reproject_until_settle_and_applies_monitor_settings() {
        let actor = actor();
        let config = json!({
            "available": true,
            "target_id": 123,
            "settings": {
                "monitor_to_capture": 0,
                "monitor_to_capture_id": "bounds:0:0:1920:1080",
                "monitor_to_capture_bounds": {"left": 0, "top": 0, "width": 1920, "height": 1080}
            }
        });
        let configured = actor
            .command("overlay", json!({"action": "configure", "config": config}))
            .unwrap();

        // Entering moving freezes reprojection without bumping generation.
        let moving = actor
            .command("overlay", json!({"action": "moving", "moving": true}))
            .unwrap();
        assert_eq!(moving["generation"], configured["generation"]);
        {
            let state = actor.0 .0.lock().unwrap();
            assert!(state.moving);
            assert!(!state.reproject);
        }

        // Settling on a second monitor updates monitor_to_capture* in place and triggers reproject.
        let next_bounds = json!({"left": 1920, "top": 0, "width": 2560, "height": 1440});
        let settled = actor
            .command(
                "overlay",
                json!({
                    "action": "moving",
                    "moving": false,
                    "monitor_settings": {
                        "monitor_to_capture": 1,
                        "monitor_to_capture_id": "bounds:1920:0:2560:1440",
                        "monitor_to_capture_bounds": next_bounds
                    }
                }),
            )
            .unwrap();
        assert_eq!(settled["generation"], configured["generation"]);
        let state = actor.0 .0.lock().unwrap();
        assert!(!state.moving);
        assert!(state.reproject);
        assert_eq!(state.config["settings"]["monitor_to_capture"], 1);
        assert_eq!(
            state.config["settings"]["monitor_to_capture_bounds"],
            next_bounds
        );
    }

    #[test]
    fn overlay_engine_migrates_retired_engines() {
        assert_eq!(
            overlay_engine(&json!({"settings": {"engine_v2": "vitaocr"}})),
            "mida_vocr"
        );
        assert_eq!(
            overlay_engine(&json!({"settings": {"engine_v2": "lens"}})),
            default_local_engine()
        );
        assert_eq!(
            overlay_engine(&json!({"settings": {"engine_v2": "vocr_lens"}})),
            default_local_engine()
        );
        assert_eq!(
            overlay_engine(&json!({"settings": {"engine_v2": "mida_vocr"}})),
            "mida_vocr"
        );
    }
}
