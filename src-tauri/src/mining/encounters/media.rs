use super::super::{reader_media, MiningService};
use crate::{settings::Settings, text_intake::Intake};
use gsm_mining::{
    config::ProfileConfig,
    encounters::Budget,
    ffmpeg::{MediaTools, ScreenshotOptions},
    text::now_epoch,
};
use std::{path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager};

pub(super) struct Media {
    _scratch: tempfile::TempDir,
    pub audio: Option<PathBuf>,
    pub picture: Option<PathBuf>,
}

pub(super) async fn capture(
    app: &AppHandle,
    service: &MiningService,
    config: &ProfileConfig,
    id: &str,
    audio: bool,
    picture: bool,
    pair: bool,
) -> Result<Media, String> {
    let intake = app.state::<Intake>();
    let mut changed = intake.clip_updates();
    // Give live dialogue time to finish. The next line supplies a tighter end
    // boundary when it appears before the timeout.
    let selection = loop {
        let line = reader_media::select(app, service, config, id)
            .ok_or("Encounter left the replay buffer")?;
        let wait = (line.line.time_epoch
            + 6.0_f64.min(config.obs.replay_buffer_duration_seconds as f64 / 2.)
            - now_epoch())
        .clamp(0., 6.);
        if line.next.is_some() || wait == 0. {
            break line;
        }
        if !matches!(
            tokio::time::timeout(Duration::from_secs_f64(wait), changed.changed()).await,
            Ok(Ok(()))
        ) {
            break line;
        }
    };
    let input = selection.acquire(app, service).await?;
    let _slot = service
        .clip_saves
        .extraction
        .acquire()
        .await
        .map_err(|e| e.to_string())?;
    let temp = service.temp_dir();
    let shared = app.state::<Settings>().paths.shared.clone();
    let pauses = service.pause_history.clone();
    let vad = service.vad.clone();
    let config = config.clone();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        input.finished(config.paths.remove_video);
        let replay = input.line_replay(&selection);
        let scratch = tempfile::tempdir_in(temp).map_err(|e| e.to_string())?;
        let tools = MediaTools::discover(Some(&shared), scratch.path().to_owned());
        let (audio, picture) = extract(
            replay,
            &tools,
            &config,
            &pauses,
            &vad,
            Budget {
                audio,
                screenshot: picture,
                paired_screenshot: pair,
            },
            |error| crate::desktop_log::warn(&app, "repeat encounters", error),
        )?;
        Ok(Media {
            _scratch: scratch,
            audio,
            picture,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn extract(
    replay: gsm_mining::reader_media::LineReplay<'_>,
    tools: &MediaTools,
    config: &ProfileConfig,
    pauses: &gsm_mining::pause_gaps::PauseHistory,
    vad: &gsm_mining::vad::VadSystem,
    budget: Budget,
    warn: impl Fn(String),
) -> Result<(Option<PathBuf>, Option<PathBuf>), String> {
    let (_, position, _, _) =
        tools.get_video_timings(replay.path, replay.line, replay.recording_end, config);
    if position <= 0. {
        return Err("Encounter is outside the captured replay".into());
    }
    let audio = budget
        .audio
        .then(|| {
            let (_, trimmed, _, _, _) = tools.get_audio_and_trim(
                replay.path,
                replay.line,
                replay.next_line_time,
                replay.recording_end,
                pauses,
                config,
            )?;
            let path = tools
                .temp_dir
                .join(format!("voice.{}", config.audio.extension));
            let result = vad.trim_audio_with_vad(
                tools,
                &trimmed,
                &path,
                Some(replay.line),
                replay.next_line_time.is_some(),
                config,
            );
            if !result.error.is_empty() {
                return Err(result.error);
            }
            Ok((result.success && result.voice_detected && path.is_file()).then_some(path))
        })
        .transpose()
        .unwrap_or_else(|error: String| {
            warn(error);
            None
        })
        .flatten();
    let picture = (budget.screenshot || (budget.paired_screenshot && audio.is_some()))
        .then(|| {
            let t = tools.get_screenshot_time(
                replay.path,
                Some(replay.line),
                replay.next_line_time,
                false,
                replay.recording_end,
                config,
            );
            let raw = tools.get_raw_screenshot(replay.path, t, &replay.line.scene)?;
            tools.encode_screenshot(
                &raw,
                &replay.line.scene,
                config,
                ScreenshotOptions {
                    source_video_path: Some(replay.path),
                    screenshot_timing: Some(t),
                    output_path: None,
                    already_processed: false,
                },
            )
        })
        .transpose()
        .unwrap_or_else(|error| {
            warn(error);
            None
        });
    Ok((audio, picture))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gsm_mining::{
        pause_gaps::PauseHistory, reader_media::LineReplay, text::GameLine, vad::VadSystem,
    };

    #[test]
    #[ignore = "requires FFmpeg on PATH and the bundled VAD model"]
    fn replay_pairs_a_screenshot_with_speech_and_skips_silence_at_the_cap() {
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let tmp = tempfile::tempdir().unwrap();
        let tools = MediaTools::discover(None, tmp.path().into());
        let replay = tmp.path().join("encounter.mkv");
        let input = repo.join("tests/assets/firered/long_background_139s.opus");
        let args = [
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=160x90:r=4",
            "-i",
            input.to_str().unwrap(),
            "-af",
            "atrim=duration=5,apad",
            "-t",
            "12",
            "-c:a",
            "libopus",
            "-c:v",
            "mpeg4",
            replay.to_str().unwrap(),
        ];
        tools
            .run_ffmpeg_checked(&args.map(str::to_owned), 0)
            .unwrap();
        let pauses = PauseHistory::new(tmp.path());
        let vad = VadSystem::new(vec![repo.join("resources/assets")]);
        let mut config = ProfileConfig::default();
        config.vad.selected_vad_model_v2 = "SILERO".into();
        let budget = Budget {
            audio: true,
            screenshot: false,
            paired_screenshot: true,
        };
        for (time, next, voiced) in [(100.5, 105., true), (108., 111., false)] {
            let line: GameLine = serde_json::from_value(
                serde_json::json!({"id":"test","text":"声","time_epoch":time,"scene":"Game"}),
            )
            .unwrap();
            let (audio, picture) = extract(
                LineReplay {
                    path: &replay,
                    recording_end: Some(112.),
                    line: &line,
                    next_line_time: Some(next),
                },
                &tools,
                &config,
                &pauses,
                &vad,
                budget,
                |error| panic!("{error}"),
            )
            .unwrap();
            assert_eq!(audio.is_some_and(|p| p.is_file()), voiced);
            assert_eq!(picture.is_some_and(|p| p.is_file()), voiced);
        }
    }
}
