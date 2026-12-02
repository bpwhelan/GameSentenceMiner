use kimochi_capture::{linux_gamescope, CaptureBackend, CaptureRequest, GamescopeCapture};
use std::{
    env,
    io::{self, Write},
    process::ExitCode,
    thread,
    time::{Duration, Instant},
};

fn capture() -> Result<(), String> {
    let app_id: u32 = env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or("Expected a Steam game ID")?;
    // Steam reports the app before a Proton game's first window is mapped.
    let deadline = Instant::now() + Duration::from_secs(8);
    let app = loop {
        if let Some(app) = linux_gamescope::running()
            .into_iter()
            .find(|app| app.app_id == app_id)
        {
            break app;
        }
        if Instant::now() >= deadline {
            return Err(
                "The game has no window yet. Wait for its title screen, then connect.".into(),
            );
        }
        thread::sleep(Duration::from_millis(150));
    };
    let request = CaptureRequest {
        source_id: linux_gamescope::app_source_id(app.app_id, app.pid),
        crop: None,
    };
    let mut backend = GamescopeCapture::new();
    let mut out = io::stdout().lock();
    let tick = Duration::from_secs_f64(1. / 30.);
    let mut next = Instant::now();
    let first_frame_deadline = next + Duration::from_secs(4);
    let mut started = false;
    loop {
        let frame = match backend.capture(&request) {
            Ok(frame) => frame,
            Err(e) if !started && e.code == "native" && Instant::now() < first_frame_deadline => {
                thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(e) => return Err(e.message),
        };
        started = true;
        // PAM carries its dimensions on every frame, including after a resolution change.
        write!(
            out,
            "P7\nWIDTH {}\nHEIGHT {}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n",
            frame.info.width, frame.info.height
        )
        .and_then(|_| out.write_all(&frame.pixels))
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())?;
        next += tick;
        let now = Instant::now();
        if next < now {
            next = now;
        } else {
            thread::sleep(next - now);
        }
    }
}

fn main() -> ExitCode {
    match capture() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
