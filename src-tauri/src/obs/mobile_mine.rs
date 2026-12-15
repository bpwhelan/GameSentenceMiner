//! Finish a phone selection using its original dialogue and the active desktop card format.
use crate::mining::pipeline::{anki_active_profile, process_phone_card, PhoneCapture};
use crate::{
    anki_connect::Collection, desktop_state::DesktopState, mining::MiningService,
    settings::Settings,
};
use gsm_mining::{
    config::{AnkiFieldConfig, ProfileConfig},
    ffmpeg::MediaTools,
    policy::prepare_anki_tags,
    text::GameLine,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{future::Future, path::PathBuf, sync::Arc};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    id: Uuid,
    event: Uuid,
    library: Uuid,
    game_id: String,
    text: String,
    term: String,
    reading: String,
    offset: usize,
    #[serde(default)]
    stereo: bool,
    #[serde(default)]
    audio_start_ms: Option<i64>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Selection {
    fn validate(&self, sentence: &str) -> Result<(), String> {
        let line: Vec<u16> = sentence.encode_utf16().collect();
        let query: Vec<u16> = self.text.encode_utf16().collect();
        if self.text.is_empty()
            || self.text.chars().count() > 90
            || self.term.is_empty()
            || self.term.len() > 800
            || self.reading.len() > 800
            || !line
                .get(self.offset..)
                .is_some_and(|tail| tail.starts_with(&query))
        {
            return Err("The selected word no longer matches the synced sentence".into());
        }
        Ok(())
    }
}
fn wav(pcm: &[u8], rate: u32, channels: u16) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(44 + pcm.len());
    bytes.extend(b"RIFF");
    bytes.extend((36 + pcm.len() as u32).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16u32.to_le_bytes());
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(channels.to_le_bytes());
    bytes.extend(rate.to_le_bytes());
    bytes.extend((rate * u32::from(channels) * 2).to_le_bytes());
    bytes.extend((channels * 2).to_le_bytes());
    bytes.extend(16u16.to_le_bytes());
    bytes.extend(b"data");
    bytes.extend((pcm.len() as u32).to_le_bytes());
    bytes.extend(pcm);
    bytes
}
/// Build an editable replay from the actual phone tracks. WAV alone is a valid audio-only replay.
fn replay(
    tools: &MediaTools,
    jpeg: &[u8],
    pcm: &[u8],
    epoch: f64,
    stereo: bool,
) -> Result<(Option<PathBuf>, f64), String> {
    let (rate, channels) = if stereo { (48000, 2) } else { (16000, 1) };
    let bytes_per_second = rate as usize * channels as usize * 2;
    if !pcm.len().is_multiple_of(channels as usize * 2) || pcm.len() > 60 * bytes_per_second {
        return Err("Invalid phone PCM length".into());
    }
    let duration = if pcm.is_empty() {
        1.0
    } else {
        pcm.len() as f64 / bytes_per_second as f64
    };
    let end = epoch + duration;
    if pcm.is_empty() && jpeg.is_empty() {
        return Ok((None, epoch));
    }
    let wav_path = tools.temp_dir.join("phone.wav");
    if !pcm.is_empty() {
        std::fs::write(&wav_path, wav(pcm, rate, channels)).map_err(err)?;
    }
    let path = if jpeg.is_empty() {
        wav_path
    } else {
        let reader =
            image::ImageReader::with_format(std::io::Cursor::new(jpeg), image::ImageFormat::Jpeg);
        let (w, h) = reader.into_dimensions().map_err(err)?;
        if w == 0 || h == 0 || w.max(h) > 1280 {
            return Err("Invalid phone screenshot dimensions".into());
        }
        let frame = tools.temp_dir.join("frame.png");
        image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg)
            .map_err(err)?
            .save(&frame)
            .map_err(err)?;
        let output = tools.temp_dir.join("phone.mkv");
        let mut args = vec![
            "-nostdin".into(),
            "-y".into(),
            "-loglevel".into(),
            "error".into(),
            "-loop".into(),
            "1".into(),
            "-framerate".into(),
            "10".into(),
            "-i".into(),
            frame.to_string_lossy().into_owned(),
        ];
        if !pcm.is_empty() {
            args.extend([
                "-i".into(),
                wav_path.to_string_lossy().into_owned(),
                "-c:a".into(),
                "copy".into(),
            ]);
        }
        args.extend([
            "-t".into(),
            format!("{duration:.6}"),
            "-c:v".into(),
            "libx264".into(),
            "-tune".into(),
            "stillimage".into(),
            "-vf".into(),
            "pad=ceil(iw/2)*2:ceil(ih/2)*2".into(),
            "-pix_fmt".into(),
            "yuv420p".into(),
            output.to_string_lossy().into_owned(),
        ]);
        tools.run_ffmpeg_checked(&args, 0)?;
        output
    };
    let stamp = std::time::Duration::try_from_secs_f64(end).map_err(err)?;
    std::fs::File::options()
        .write(true)
        .open(&path)
        .and_then(|f| f.set_modified(std::time::UNIX_EPOCH + stamp))
        .map_err(err)?;
    Ok((Some(path), end))
}

async fn anki(collection: &Collection<'_>, action: &str, params: Value) -> Result<Value, String> {
    collection
        .call(action, params, |raw| {
            serde_json::from_str(raw.get()).map_err(err)
        })
        .await
}
fn field<'a>(names: &'a [Value], config: &AnkiFieldConfig) -> Result<Option<&'a str>, String> {
    if !config.is_active() {
        return Ok(None);
    }
    names
        .iter()
        .filter_map(Value::as_str)
        .find(|s| s.eq_ignore_ascii_case(&config.name))
        .map(Some)
        .ok_or_else(|| {
            format!(
                "The selected Anki note type has no field named {}",
                config.name
            )
        })
}
fn escaped(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
async fn dictionary_note<F: Future<Output = Result<Value, String>>>(
    collection: &Collection<'_>,
    config: &ProfileConfig,
    tag: &str,
    scene: &str,
    sentence: &str,
    build: impl FnOnce() -> F,
) -> Result<u64, String> {
    let found = anki(
        collection,
        "findNotes",
        json!({"query":format!("tag:{tag}")}),
    )
    .await?;
    if let Some(id) = found
        .as_array()
        .ok_or("Invalid Anki lookup response")?
        .first()
    {
        return id
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(|| "Invalid Anki note ID".into());
    }
    let draft = build().await?;
    let mut note = draft["note"].clone();
    let model = note["modelName"]
        .as_str()
        .ok_or("Desktop dictionary returned no note type")?;
    let names = anki(collection, "modelFieldNames", json!({"modelName":model})).await?;
    let names = names.as_array().ok_or("Invalid Anki fields")?;
    let fields = note["fields"]
        .as_object_mut()
        .ok_or("Desktop reader returned no fields")?;
    if let Some(name) = field(names, &config.anki.sentence)? {
        if fields
            .get(name)
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
        {
            fields.insert(name.into(), json!(escaped(sentence)));
        }
    }
    let tags = note["tags"]
        .as_array_mut()
        .ok_or("Desktop reader returned no note tags")?;
    tags.extend(
        prepare_anki_tags(config, scene)
            .into_iter()
            .map(Value::String),
    );
    tags.push(json!(tag));
    note["options"]["allowDuplicate"] = json!(true);
    anki(collection, "addNote", json!({"note":note}))
        .await?
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or_else(|| "Anki did not confirm the saved note".into())
}

pub(super) async fn finish(
    app: &AppHandle,
    device: &str,
    mine: Value,
    body: Vec<u8>,
    image_bytes: usize,
    digest: [u8; 32],
) -> Result<Value, String> {
    if image_bytes > body.len() || Sha256::digest(&body)[..] != digest {
        return Err("Mobile media checksum mismatch".into());
    }
    let choice: Selection = serde_json::from_value(mine).map_err(err)?;
    let (id, library, event) = (
        choice.id.to_string(),
        choice.library.to_string(),
        choice.event.to_string(),
    );
    let settings = app.state::<Settings>();
    let db = settings.paths.active.join("gsm.db");
    let history = app.state::<Arc<gsm_history::History>>();
    let (received, sentence, scene) = history
        .mobile_mine_source(&db, &library, device, &id, &event, &choice.game_id)
        .map_err(err)?;
    let receipt = |n: u64| json!({"id":id,"library":library,"noteId":n});
    if let Some(n) = received {
        return Ok(receipt(n as u64));
    }
    choice.validate(&sentence)?;
    let service = app.state::<Arc<MiningService>>();
    let draft = history.mobile_draft(&db, device, &id).map_err(err)?;
    let config = match &draft {
        Some((_, options, _)) => service
            .named_profile(options["name"].as_str().unwrap_or("Default"))
            .restore_mining_options(options.clone())?,
        None => service.load_config()?,
    };
    if !config.anki.enabled {
        return Err("Enable Anki in the desktop GSM profile to sync mines".into());
    }
    let url = reqwest::Url::parse(&config.anki.url).map_err(err)?;
    let http = app.state::<DesktopState>();
    let collection = Collection {
        client: &http.http,
        url: &url,
        api_key: config.anki.api_key(),
    };
    let anki_profile = anki_active_profile(&collection).await?;
    let previous = if let Some((original, _, note)) = draft {
        if original != anki_profile {
            return Err(format!(
                "Open Anki collection {original} to finish this mine"
            ));
        }
        note
    } else {
        history
            .begin_mobile_draft(
                &db,
                device,
                &id,
                &anki_profile,
                &config.saved_mining_options()?,
            )
            .map_err(err)?;
        None
    };
    let rows = history
        .mobile_mine_context(
            &db,
            device,
            &event,
            &choice.game_id,
            config.ai.dialogue_context_length.max(12),
        )
        .map_err(err)?;
    let index = rows
        .iter()
        .position(|row| row["event"] == event)
        .ok_or("Missing captured sentence")?;
    let mut lines: Vec<GameLine> = serde_json::from_value(Value::Array(rows)).map_err(err)?;
    for i in 1..lines.len() {
        lines[i].prev_id = Some(lines[i - 1].id.clone());
        lines[i - 1].next_id = Some(lines[i].id.clone());
    }
    let selected = lines[index].clone();
    let epoch = choice.audio_start_ms.filter(|&ms| ms > 0)
        .map_or(selected.time_epoch, |ms| ms as f64 / 1000.);
    let scratch = tempfile::tempdir_in(service.temp_dir()).map_err(err)?;
    let tools = MediaTools::discover(Some(&settings.paths.shared), scratch.path().to_owned());
    let has_audio = body.len() > image_bytes;
    let (path, end_epoch) = tauri::async_runtime::spawn_blocking(move || {
        let (image, pcm) = body.split_at(image_bytes);
        replay(&tools, image, pcm, epoch, choice.stereo)
    })
    .await
    .map_err(err)??;
    let key = Uuid::new_v5(
        &Uuid::NAMESPACE_OID,
        format!("{library}/{device}/{id}").as_bytes(),
    );
    let tag = format!("gsm_mobile_{}", key.simple());
    let note = match previous {
        Some(note) => note,
        None => {
            let selection = json!({"reader":"local","sentence":sentence,"scene":scene,"offset":choice.offset,"term":choice.term,"reading":choice.reading});
            let note = dictionary_note(&collection, &config, &tag, &scene, &sentence, || {
                crate::reader_service::remote_dictionary(app, &choice.text, Some(selection))
            })
            .await?;
            history
                .record_mobile_draft(&db, device, &id, note)
                .map_err(err)?;
            note
        }
    };
    let capture = PhoneCapture {
        config,
        anki_profile,
        lines,
        selected,
        replay: path,
        has_image: image_bytes > 0,
        audio_window: has_audio.then_some([epoch, end_epoch]),
        end_epoch,
    };
    let final_note = process_phone_card(app, &service, note, capture).await?;
    history
        .finish_mobile_draft(&db, device, &id, final_note)
        .map_err(err)?;
    Ok(receipt(final_note))
}

#[cfg(test)]
#[path = "mobile_mine_test.rs"]
mod tests;
