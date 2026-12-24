//! JSON-lines control protocol. OCR headers precede packed RGBA or Gray8 bytes.
mod black_bars;
use base64::Engine;
use gsm_ocr_frame::GrayMode;
use gsm_replay::replay::error;
use gsm_replay::session::{lock, Backend, Session, SessionOptions, Snapshot};
use kimochi_capture::pixels::{box_downscale, crop_pixels, fit_within};
use kimochi_capture::{crop_rect, platform_backend, CaptureRequest, Crop, Frame, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Deserialize)]
struct Request {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}

struct Service {
    backend: Backend,
    session: Option<Session>,
}

fn frame_result(frame: &Frame) -> Result<Value> {
    Ok(
        json!({"image": format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(frame.png()?)), "info": frame.info}),
    )
}

// Keep original pixel dimensions available to the editor while bounding IPC payloads.
fn preview_result(frame: &Frame, edge: u32) -> Result<Value> {
    let (w, h) = (frame.info.width, frame.info.height);
    let (width, height) = fit_within(w, h, edge);
    let mut result = if (width, height) == (w, h) {
        frame_result(frame)?
    } else {
        let mut info = frame.info.clone();
        info.width = width;
        info.height = height;
        info.stride = width as usize * 4;
        frame_result(&Frame {
            info,
            pixels: box_downscale(&frame.pixels, w, h, width, height),
        })?
    };
    result["width"] = json!(w);
    result["height"] = json!(h);
    Ok(result)
}

fn string<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| error("invalid_request", format!("{field} is required")))
}

impl Service {
    fn crop_suggestion(&mut self, source: &str, params: &Value) -> Result<Option<black_bars::Suggestion>> {
        let previous: Option<Crop> = serde_json::from_value(params["previous_crop"].clone())
            .map_err(|e| error("invalid_crop", e))?;
        let live = self.session.as_ref().filter(|s| s.recording_source(source));
        let recording_only = params["recording_only"] == true;
        if recording_only && live.is_none() {
            return Ok(None);
        }
        let frame = match live.map(Session::uncropped_game_frame).transpose()?.flatten() {
            Some(frame) => frame,
            None if recording_only && previous.is_none() && !cfg!(target_os = "linux") => return Ok(None),
            None => {
                // Never keep an uncropped WGC stream running just for border
                // checks, or hold the recorder's mutex while WGC starts up.
                #[cfg(windows)]
                let frame = if live.is_some() {
                    platform_backend()?.thumbnail(source, u32::MAX)?
                } else {
                    lock(&self.backend).thumbnail(source, u32::MAX)?
                };
                #[cfg(not(windows))]
                let frame = lock(&self.backend).thumbnail(source, u32::MAX)?;
                Arc::new(frame)
            }
        };
        let (width, height) = (frame.info.width, frame.info.height);
        let client = lock(&self.backend).client_crop(source, width, height);
        Ok(black_bars::detect(&frame.pixels, width, height, client, previous))
    }

    fn source_frame(&mut self, source: &str, gray: Option<GrayMode>, continuous: bool) -> Result<Snapshot> {
        if let Some(session) = self.session.as_ref().filter(|s| s.recording_source(source)) {
            if let Some(frame) = session.game_snapshot(gray)? {
                return Ok(frame);
            }
            // A presentation surface can belong to Magpie. Read the game's
            // client once for OCR without keeping a second WGC stream running.
            #[cfg(windows)]
            if session.uses_direct_gpu() {
                return Ok(Snapshot::Color(Arc::new(platform_backend()?.thumbnail(source, u32::MAX)?)));
            }
            return lock(&self.backend).capture_shared(&CaptureRequest {
                source_id: source.into(),
                crop: None,
            }).map(Snapshot::Color);
        }
        let mut backend = lock(&self.backend);
        if continuous && self.session.is_none() {
            // A thumbnail opens and tears down WGC on every call. Reuse the
            // backend's bounded, idle-expiring session for automatic scans.
            let request = CaptureRequest { source_id: source.into(), crop: None };
            let frame = backend.capture_shared(&request);
            // An idle resized window may never repaint into the new WGC pool.
            // Rebind once, only when no recording owns the backend.
            #[cfg(windows)]
            if matches!(&frame, Err(e) if e.code == "unavailable") {
                backend.close();
                return backend.capture_shared(&request).map(Snapshot::Color);
            }
            return frame.map(Snapshot::Color);
        }
        Ok(Snapshot::Color(Arc::new(backend.thumbnail(source, u32::MAX)?)))
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        match method {
            "version" => Ok(json!({"protocol": 1, "version": env!("CARGO_PKG_VERSION")})),
            "sources" => {
                let mut backend = lock(&self.backend);
                let sources = backend.enumerate()?;
                Ok(
                    json!({"sources": sources, "capabilities": backend.capabilities(), "permission": backend.permission()}),
                )
            }
            // Private worker pipe only. Never attach the token to the permission
            // response or catalog, which are also forwarded to the renderer.
            "portal_token" => Ok(json!(kimochi_capture::portal_restore_token())),
            "permission" => {
                let backend = lock(&self.backend);
                let restore = params["restore_token"].as_str();
                if backend.capabilities().system_picker_required && backend.permission() != "granted" {
                    kimochi_capture::set_portal_restore_token(restore);
                }
                let mut granted = backend.request_permission();
                #[cfg(target_os = "linux")]
                if !granted && restore.is_some() && matches!(
                    kimochi_capture::last_portal_pick_error().as_deref(),
                    Some(reason) if !matches!(reason, "cancelled" | "The system picker timed out")
                ) {
                    // Some portals reject an expired token before showing their picker.
                    kimochi_capture::set_portal_restore_token(None);
                    granted = backend.request_permission();
                }
                Ok(
                    json!({"granted": granted, "permission": backend.permission(),
                        "systemPickerRequired": backend.capabilities().system_picker_required}),
                )
            }
            "preview" => {
                let source = string(&params, "source_id")?;
                let edge = params
                    .get("edge")
                    .and_then(Value::as_u64)
                    .unwrap_or(480)
                    .clamp(64, 1280) as u32;
                frame_result(&lock(&self.backend).thumbnail(source, edge)?)
            }
            "suggest_crop" => {
                let source = string(&params, "source_id")?;
                Ok(json!(self.crop_suggestion(source, &params)?.map(|s| s.picture)))
            }
            "screenshot" | "check_crop" => {
                let source = string(&params, "source_id")?;
                let raw = params["source_frame"] == true;
                let crop: Option<Crop> = serde_json::from_value(params["crop"].clone())
                    .map_err(|e| error("invalid_crop", e))?;
                if method == "check_crop" && params["require_detected"] == true {
                    let detected = self.crop_suggestion(source, &params)?
                        .filter(|s| Some(s.picture) == crop)
                        .ok_or_else(|| error("stale_crop", "The black borders changed. Check the capture preview again."))?;
                    return Ok(json!(detected.saved));
                }
                let live = self.session.as_ref().filter(|s| s.recording_source(source));
                if method == "check_crop" {
                    let Some(crop) = crop else {
                        return Ok(Value::Null);
                    };
                    let frame = match live
                        .map(Session::frame).transpose()?
                        .filter(|frame| frame.info.source_id == source)
                    {
                        Some(frame) => frame,
                        None => Arc::new(lock(&self.backend).thumbnail(source, u32::MAX)?),
                    };
                    let [_, _, w, h] =
                        crop_rect(Some(crop), frame.info.full_width, frame.info.full_height)?;
                    if w < 2 || h < 2 || crop.width < 2 || crop.height < 2 {
                        return Err(error(
                            "invalid_crop",
                            "The crop must be at least 2 × 2 pixels",
                        ));
                    }
                    return Ok(json!(crop));
                }
                let frame = if raw {
                    self.source_frame(source, None, false)?.color()?
                } else if let Some(session) = live {
                    session.output_frame()?
                } else {
                    let presentation: Option<CaptureRequest> =
                        serde_json::from_value(params["presentation"].clone())
                            .map_err(|e| error("invalid_request", e))?;
                    let scaled = presentation
                        .filter(|p| gsm_replay::presentation_matches(source, &p.source_id))
                        .and_then(|request| lock(&self.backend).capture(&request).ok());
                    let use_game_crop = scaled.is_none();
                    let mut frame = match scaled {
                        Some(frame) => frame,
                        None => lock(&self.backend).thumbnail(source, u32::MAX)?,
                    };
                    let crop = crop.or_else(|| lock(&self.backend).client_crop(source, frame.info.width, frame.info.height));
                    if let Some(crop) = crop.filter(|_| use_game_crop) {
                        let rect = crop_rect(Some(crop), frame.info.width, frame.info.height)?;
                        frame.pixels = crop_pixels(&frame.pixels, frame.info.width, rect);
                        frame.info.crop_pixels = rect;
                        frame.info.width = rect[2];
                        frame.info.height = rect[3];
                        frame.info.stride = rect[2] as usize * 4;
                    }
                    match params["max_height"].as_u64() {
                        Some(height) => {
                            gsm_replay::session::recording_preview(frame, height.min(4320) as u32)
                        }
                        None => Arc::new(frame),
                    }
                };
                match params["edge"].as_u64() {
                    Some(edge) => {
                        let mut result = preview_result(&frame, edge.clamp(64, 1280) as u32)?;
                        if raw {
                            let (width, height) = (frame.info.width, frame.info.height);
                            let client = lock(&self.backend).client_crop(source, width, height);
                            if let Some(area) = client {
                                result["clientCrop"] = json!(area);
                            }
                            if params["detect_black_bars"] == true {
                                result["suggestedCrop"] = json!(black_bars::detect(
                                    &frame.pixels, width, height, client, None,
                                ).and_then(|s| s.saved));
                            }
                        }
                        Ok(result)
                    }
                    None => frame_result(&frame),
                }
            }
            "start" | "start_remote" => {
                let mut params = params;
                let remote = if method == "start_remote" {
                    let input = params
                        .as_object_mut()
                        .and_then(|p| p.remove("input"))
                        .unwrap_or_default();
                    Some(
                        serde_json::from_value(input)
                            .map_err(|e| error("invalid_remote_input", e))?,
                    )
                } else {
                    None
                };
                let options: SessionOptions =
                    serde_json::from_value(params).map_err(|e| error("invalid_request", e))?;
                if remote.is_none() {
                    options.validate()?;
                }
                // A selection never shares replay history with the previous game.
                self.session.take();
                let mut session = match remote {
                    Some(input) => Session::start_remote(options, input)?,
                    None => Session::start(self.backend.clone(), options)?,
                };
                let status = session.status();
                self.session = Some(session);
                Ok(json!(status))
            }
            "set_presentation" => {
                let source = string(&params, "source_id")?;
                let session = self
                    .session
                    .as_ref()
                    .filter(|s| s.recording_source(source))
                    .ok_or_else(|| error("stale_source", "The recording target changed"))?;
                session.set_presentation(
                    serde_json::from_value(params["presentation"].clone())
                        .map_err(|e| error("invalid_request", e))?,
                );
                Ok(Value::Null)
            }
            "stop" | "stop_for_switch" => {
                let status = self.session.take().map(|mut session| {
                    session.stop();
                    session.status()
                });
                // A Wayland share is owned by the backend. Retargeting inside
                // the same share must keep the portal session alive.
                if method == "stop" {
                    lock(&self.backend).close();
                }
                Ok(json!(status))
            }
            "status" => Ok(match &mut self.session {
                Some(session) => json!(session.status()),
                None => {
                    json!({"running": false, "source_id": null, "buffered_seconds": 0, "error": null})
                }
            }),
            _ => Err(error(
                "unknown_method",
                format!("Unknown capture operation: {method}"),
            )),
        }
    }
}

fn main() {
    if let Err(error) = gsm_replay::replay::prepare_media_processes() {
        eprintln!("{}", json!(error));
        std::process::exit(1);
    }
    let backend = match platform_backend() {
        Ok(backend) => backend,
        Err(error) => {
            eprintln!("{}", json!(error));
            std::process::exit(1);
        }
    };
    let mut service = Service {
        backend: Arc::new(Mutex::new(backend)),
        session: None,
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let mut exports = Vec::<std::thread::JoinHandle<()>>::new();
    let mut longplay_exports = Vec::<std::thread::JoinHandle<()>>::new();
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.len() > 1_048_576 {
            break;
        }
        let request = serde_json::from_str::<Request>(&line);
        if let Ok(request) = &request {
            if request.method == "ocr_frame" {
                let gray = serde_json::from_value(request.params["gray"].clone()).ok();
                let continuous = request.params["continuous"] == true;
                let frame = string(&request.params, "source_id")
                    .and_then(|id| service.source_frame(id, gray, continuous));
                let written = match frame {
                    Ok(frame) => respond_frame(request.id, frame, gray),
                    Err(error) => respond(json!({"id":request.id,"error":error})),
                };
                if written.is_err() {
                    break;
                }
                continue;
            }
            if request.method == "finish_longplay" {
                longplay_exports.retain(|job| !job.is_finished());
                let job = (|| {
                    if longplay_exports.len() >= 2 {
                        return Err(error("busy", "Media exports are still in progress"));
                    }
                    Ok((
                        std::path::PathBuf::from(string(&request.params, "directory")?),
                        std::path::PathBuf::from(string(&request.params, "ffmpeg")?),
                        request
                            .params
                            .get("recover")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    ))
                })();
                match job {
                    Ok((directory, ffmpeg, recover)) => {
                        let id = request.id;
                        let cancel = cancel.clone();
                        longplay_exports.push(std::thread::spawn(move || {
                            let response = match gsm_replay::longplay::finish_archive(
                                &directory, &ffmpeg, &cancel, recover,
                            ) {
                                Ok(result) => json!({"id": id, "result": result}),
                                Err(error) => json!({"id": id, "error": error}),
                            };
                            let _ = respond(response);
                        }));
                    }
                    Err(error) => {
                        if respond(json!({"id": request.id, "error": error})).is_err() {
                            break;
                        }
                    }
                }
                continue;
            }
            if request.method == "save" {
                exports.retain(|job| !job.is_finished());
                let job = (|| {
                    if exports.len() >= 2 {
                        return Err(error("busy", "Two replay exports are already in progress"));
                    }
                    let destination = string(&request.params, "path")?;
                    let session = service.session.as_mut().ok_or_else(|| {
                        error("not_recording", "Start the replay buffer before saving")
                    })?;
                    let job = session.prepare_save(
                        Path::new(destination),
                        request.params.get("seconds").and_then(Value::as_f64),
                    )?;
                    Ok(if request.params["private_mining"] == true {
                        job.for_mining()
                    } else {
                        job
                    })
                })();
                match job {
                    Ok(job) => {
                        let id = request.id;
                        let cancel = cancel.clone();
                        exports.push(std::thread::spawn(move || {
                            let response = match job.finish(&cancel) {
                                Ok(result) => json!({"id": id, "result": result}),
                                Err(error) => json!({"id": id, "error": error}),
                            };
                            let _ = respond(response);
                        }));
                    }
                    Err(error) => {
                        if respond(json!({"id": request.id, "error": error})).is_err() {
                            break;
                        }
                    }
                }
                continue;
            }
        }
        let response = match request {
            Ok(request) => match service.call(&request.method, request.params) {
                Ok(result) => json!({"id": request.id, "result": result}),
                Err(error) => json!({"id": request.id, "error": error}),
            },
            Err(error) => {
                json!({"id": null, "error": {"code": "invalid_request", "message": error.to_string()}})
            }
        };
        if respond(response).is_err() {
            break;
        }
    }
    cancel.store(true, Ordering::SeqCst);
    drop(service.session.take());
    for job in exports.into_iter().chain(longplay_exports) {
        let _ = job.join();
    }
    lock(&service.backend).close();
}

fn respond(response: Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    writeln!(output, "{response}").and_then(|_| output.flush())
}

fn respond_frame(id: u64, frame: Snapshot, gray: Option<GrayMode>) -> io::Result<()> {
    // Never modify shared recording/screenshot pixels. When the GPU supplied
    // Gray8, send its readback directly, otherwise use the portable conversion.
    let luma;
    let (width, height, data) = match &frame {
        Snapshot::Gray { width, height, pixels } => (*width, *height, pixels.as_slice()),
        Snapshot::Color(color) => {
            let (w, h) = (color.info.width, color.info.height);
            if !(1..=64_000_000).contains(&(u64::from(w) * u64::from(h)))
                || color.pixels.len() != w as usize * h as usize * 4 {
                return respond(json!({"id":id,"error":error("invalid_frame", "Invalid RGBA frame size")}));
            }
            luma = gray.map(|mode| mode.convert(&color.pixels));
            (w, h, luma.as_deref().unwrap_or(&color.pixels))
        }
    };
    let pixels = u64::from(width) * u64::from(height);
    if !(1..=64_000_000).contains(&pixels) || data.len() as u64 != pixels * if gray.is_some() { 1 } else { 4 } {
        return respond(json!({"id":id,"error":error("invalid_frame", "Invalid OCR frame size")}));
    }
    let header = if gray.is_some() {
        json!({"id":id,"gray8":[width,height]})
    } else {
        json!({"id":id,"rgba":[width,height]})
    };
    // Keep the header and pixels together even when a replay export finishes mid-write.
    let mut output = io::stdout().lock();
    writeln!(output, "{header}")?;
    output.write_all(data)?;
    output.flush()
}
