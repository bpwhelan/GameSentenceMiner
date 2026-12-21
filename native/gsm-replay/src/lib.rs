mod audio_stream;
mod export;
pub mod longplay;
pub mod replay;
mod ring;
pub mod session;
mod ts_mux;

// The capture ring is mono, but replay consumers historically receive stereo.
// Duplicate the signal at unity gain: a single-channel export changes how the
// user's loudnorm dual_mono setting behaves before Anki's final mono downmix.
pub const PLAYBACK_AUDIO_FILTER: &str = "pan=stereo|c0=c0|c1=c0";

use kimochi_capture::{CaptureError, Platform, Result, SourceId};

/// Windows must never reinterpret a display/missing PID as desktop loopback.
pub fn audio_target(source_id: &str, windows: bool) -> Result<Option<u32>> {
    match SourceId::parse(source_id) {
        Some(SourceId::Window {
            platform: Platform::Windows,
            pid: Some(pid),
            ..
        }) if pid > 0 && windows => Ok(Some(pid)),
        Some(_) if !windows => Ok(None),
        _ => Err(CaptureError::new(
            "target_audio_required",
            "Choose an application window for target-only audio.",
        )),
    }
}

/// A scaler HWND can outlive a change of game. Revalidate Magpie's binding
/// immediately before reading it, including between desktop polling ticks.
#[cfg(windows)]
pub fn presentation_matches(game: &str, scaler: &str) -> bool {
    use windows::{
        core::w,
        Win32::{
            Foundation::HWND,
            UI::WindowsAndMessaging::{GetPropW, GetWindowThreadProcessId, IsWindowVisible},
        },
    };
    fn window(id: &str) -> Option<(HWND, u32)> {
        let SourceId::Window {
            platform: Platform::Windows,
            handle,
            pid: Some(pid),
        } = SourceId::parse(id)?
        else {
            return None;
        };
        let handle = usize::from_str_radix(handle.trim_start_matches("0x"), 16).ok()?;
        Some((HWND(handle as *mut _), pid))
    }
    let (Some((source, pid)), Some((output, owner))) = (window(game), window(scaler)) else {
        return false;
    };
    let mut current = 0;
    unsafe {
        GetWindowThreadProcessId(source, Some(&mut current));
        if current == 0 || current != pid {
            return false;
        }
        GetWindowThreadProcessId(output, Some(&mut current));
        current == owner
            && IsWindowVisible(output).as_bool()
            && GetPropW(output, w!("Magpie.SrcHWND")).0 == source.0
    }
}

#[cfg(not(windows))]
pub fn presentation_matches(_: &str, _: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_audio_is_tied_to_the_chosen_process() {
        assert_eq!(
            audio_target("windows:window:abcd:42", true).unwrap(),
            Some(42)
        );
        for source in [
            "windows:display:abcd",
            "windows:window:abcd",
            "windows:window:abcd:0",
            "macos:window:1:42",
            "",
        ] {
            assert!(audio_target(source, true).is_err(), "{source}");
        }
    }

    #[test]
    fn non_windows_audio_uses_the_platform_backend() {
        assert_eq!(audio_target("portal:window:42", false).unwrap(), None);
    }
}
