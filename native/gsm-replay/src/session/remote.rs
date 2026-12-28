//! Decode the approved Android stream into the native recorder's latest frame and audio ring.
use super::*;
use kimochi_capture::FrameInfo;
use std::io::Read;
use std::net::TcpListener;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteInput {
    port: u16,
    format: String,
    portrait: bool,
}

pub(super) struct Decoder {
    child: Child,
    audio: Option<TcpListener>,
}

impl Decoder {
    pub(super) fn open(options: &SessionOptions, input: RemoteInput) -> Result<(Self, Frame)> {
        if !matches!(input.format.as_str(), "flv" | "mov")
            || input.port == 0
            || !options.source_id.starts_with("android:")
        {
            return Err(error("remote_input", "Invalid Android capture source"));
        }
        let (w, h) = if input.portrait {
            (720, 1280)
        } else {
            (1280, 720)
        };
        let mut cmd = hidden_command(&options.ffmpeg);
        cmd.args(["-nostdin","-hide_banner","-loglevel","error","-protocol_whitelist","tcp",
            "-probesize","2048","-analyzeduration","1","-fpsprobesize","0","-threads","1",
            "-f",&input.format,"-i",&format!("tcp://127.0.0.1:{}",input.port),
            "-map","0:v:0","-vf",&format!("scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2"),
            "-fps_mode","passthrough","-pix_fmt","rgba","-threads","1","-flush_packets","1","-f","rawvideo","pipe:1"]);
        let audio = if options.audio {
            let listener =
                TcpListener::bind(("127.0.0.1", 0)).map_err(|e| error("remote_audio", e))?;
            listener
                .set_nonblocking(true)
                .map_err(|e| error("remote_audio", e))?;
            let addr = listener
                .local_addr()
                .map_err(|e| error("remote_audio", e))?;
            cmd.args([
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                "48000",
                "-flush_packets",
                "1",
                "-f",
                "f32le",
                &format!("tcp://{addr}"),
            ]);
            Some(listener)
        } else {
            None
        };
        let child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| error("remote_decoder", e))?;
        let frame = Frame {
            info: FrameInfo {
                source_id: options.source_id.clone(),
                width: w,
                height: h,
                stride: w as usize * 4,
                full_width: w,
                full_height: h,
                crop_pixels: [0, 0, w, h],
                scale_factor: 1.0,
                source_bounds: None,
                pixel_format: "rgba8",
                color_space: "srgb",
                resolve_ms: 0.0,
                acquisition_ms: 0.0,
                pixels_ms: 0.0,
                total_ms: 0.0,
            },
            pixels: vec![0; w as usize * h as usize * 4],
        };
        Ok((Self { child, audio }, frame))
    }

    pub(super) fn read_frames(&mut self, session: &mut Session) {
        let state = session.shared.clone();
        let (info, len) = {
            let latest = lock(&state.latest);
            let frame = latest.frame.as_ref().expect("Android uses CPU frames");
            (frame.info.clone(), frame.pixels.len())
        };
        let mut video = self.child.stdout.take().expect("piped decoder frames");
        session.threads.push(thread::spawn(move || {
            let mut pixels = vec![0; len];
            while !state.stop.load(Ordering::Acquire) {
                if let Err(e) = video.read_exact(&mut pixels) {
                    if !state.stop.load(Ordering::Acquire) {
                        state.fail(error("remote_video", e));
                    }
                    break;
                }
                let previous = lock(&state.latest).frame.replace(Arc::new(Frame {
                    info: info.clone(),
                    pixels,
                }));
                pixels = recycle_pixels(previous, len);
            }
        }));
        if let Some(listener) = self.audio.take() {
            let state = session.shared.clone();
            session.threads.push(thread::spawn(move || {
                if let Err(e) = receive_audio(listener, &state) {
                    if !state.stop.load(Ordering::Acquire) {
                        state.fail(error("remote_audio", e));
                    }
                }
            }));
        }
    }
}

// The decoder's output size is fixed. Reuse the displaced pixels only after
// the encoder and any simultaneous OCR or preview request have let go.
pub(super) fn recycle_pixels(previous: Option<Arc<Frame>>, len: usize) -> Vec<u8> {
    previous
        .and_then(Arc::into_inner)
        .map(|frame| frame.pixels)
        .unwrap_or_else(|| vec![0; len])
}

fn receive_audio(listener: TcpListener, state: &Shared) -> std::io::Result<()> {
    let mut stream = loop {
        if state.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        match listener.accept() {
            Ok((s, _)) => break s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5))
            }
            Err(e) => return Err(e),
        }
    };
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(15)))?;
    let mut bytes = [0u8; 4096];
    let mut samples = [0f32; 1024];
    let duration = samples.len() as f64 * 1000.0 / 48000.0;
    let mut next = None;
    while !state.stop.load(Ordering::Acquire) {
        stream.read_exact(&mut bytes)?;
        for (sample, b) in samples.iter_mut().zip(bytes.chunks_exact(4)) {
            *sample = f32::from_le_bytes(b.try_into().unwrap());
        }
        let start = next.unwrap_or_else(|| now_ms() - duration);
        lock(&state.audio).push(start, 48000, &samples);
        state.audio_progress.samples_ready();
        next = Some(start + duration);
    }
    Ok(())
}

impl Drop for Decoder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
