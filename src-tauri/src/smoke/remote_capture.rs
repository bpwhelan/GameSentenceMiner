use super::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use p256::{
    ecdsa::{signature::Signer, Signature, SigningKey},
    elliptic_curve::rand_core::OsRng,
    pkcs8::EncodePublicKey,
};
use tokio::net::TcpStream;

async fn response(socket: &mut BufReader<TcpStream>) -> Result<Value, String> {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(95), socket.read_line(&mut line))
        .await
        .map_err(|_| "Remote host timed out")?
        .map_err(|e| e.to_string())?;
    let response: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    if response["ok"] != true {
        return Err(response["error"].to_string());
    }
    Ok(response["data"].clone())
}

async fn connect(
    port: u16,
    key: &SigningKey,
    mut header: Value,
) -> Result<(Value, TcpStream), String> {
    let mut socket = BufReader::new(
        TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|e| e.to_string())?,
    );
    header["v"] = json!(2);
    header["publicKey"] = json!(STANDARD.encode(
        key.verifying_key()
            .to_public_key_der()
            .map_err(|e| e.to_string())?
            .as_bytes()
    ));
    let header = header.to_string();
    socket
        .get_mut()
        .write_all(format!("{header}\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let challenge = response(&mut socket).await?;
    let nonce = challenge["challenge"].as_str().ok_or("Missing challenge")?;
    let signature: Signature = key.sign(format!("GSM Remote v2\n{nonce}\n{header}").as_bytes());
    let proof = STANDARD.encode(signature.to_der().as_bytes());
    socket
        .get_mut()
        .write_all(format!("{proof}\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    Ok((response(&mut socket).await?, socket.into_inner()))
}

async fn verify_remote_overlay(
    app: &AppHandle,
    overlay: &crate::overlay_host::OverlayHost,
    window: &WebviewWindow,
) -> Result<(), String> {
    // The dictionary may navigate the initial webview. Observe the current
    // document and use an allowed clear to confirm it received the whole batch.
    evaluate_raw(app, window, r#"(() => {
        window.remoteFixtureResult = new Promise(resolve => {
            let layouts = 0;
            const ipc = require('electron').ipcRenderer;
            function observe(_, frame) {
                if (frame.type !== 'ws2') return;
                const msg = JSON.parse(frame.data);
                const layout = msg.type === 'ocr_text_revalidated' ? msg.payload : msg;
                if (layout?.type === 'word_coordinates' && layout.data?.length) layouts++;
                if (msg.fixtureClear) {
                    ipc.removeListener('overlay-websocket-data', observe);
                    resolve(layouts);
                }
            }
            ipc.on('overlay-websocket-data', observe);
        });
        return true;
    })()"#).await?;
    let layout = json!({"type":"word_coordinates","data":[{"text":"字幕","bounding_rect":{"x1":10,"y1":10}}]});
    overlay.handle_ws2_text(app, &layout.to_string()).await;
    overlay.handle_ws2_text(app, &json!({"type":"ocr_text_revalidated","payload":layout}).to_string()).await;
    overlay.handle_ws2_text(app, r#"{"type":"word_coordinates","data":[],"fixtureClear":true}"#).await;
    let received = evaluate_raw(app, window,
        "Promise.race([window.remoteFixtureResult, new Promise(resolve => setTimeout(() => resolve('clear timed out'), 3000))])",
    ).await?;
    let visible = window.is_visible().map_err(|e| e.to_string())?;
    if visible || received != 0 {
        return Err(format!("Remote overlay routing failed: visible={visible}, layouts={received}"));
    }
    Ok(())
}

/// Exercise the public protocol and recorder with an Android clip and an isolated OBS profile.
pub(super) async fn run(app: &AppHandle) -> Result<Value, String> {
    let path = std::env::var_os("GSM_REMOTE_TEST_MEDIA")
        .ok_or("Provide an Android FLV or fragmented MP4 clip")?;
    let clip = tokio::fs::read(path).await.map_err(|e| e.to_string())?;
    app.state::<std::sync::Arc<crate::mining::MiningService>>()
        .refresh_profile(app)?;
    crate::auto_launcher::AutoLauncher::start(app);
    let obs = app.state::<crate::obs::Obs>();
    let kind = if obs.native_enabled() {
        "remote"
    } else {
        "obs"
    };
    if obs.native_enabled() {
        tokio::time::timeout(Duration::from_secs(12), async {
            while obs.game_session()["connected"] != true {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .map_err(|_| "Native capture did not initialize")?;
    }
    let original = obs.current_scene(app).await?;
    let host = service_call(app, "obs.remote.status", &[]).await?;
    let port = host["port"]
        .as_u64()
        .ok_or("Remote listener is unavailable")? as u16;
    let key = SigningKey::random(&mut OsRng);
    let feed_request = json!({"action":"feed","game":"Capture fixture"});
    if connect(port, &key, feed_request.clone()).await.is_ok() {
        return Err("An unapproved device could read the text feed".into());
    }
    let pair = json!({"action":"pair","device":"GSM smoke fixture"});
    connect(port, &key, pair.clone()).await?;
    tokio::time::timeout(Duration::from_secs(3), connect(port, &key, pair))
        .await
        .map_err(|_| "Desktop asked for approval twice")??;
    let overlay = app.state::<crate::overlay_host::OverlayHost>();
    overlay.start(app, None, "smoke").await?;
    let window = wait_window_ready(app, OVERLAY_MAIN_LABEL, Duration::from_secs(25)).await?;
    let run: Result<Value, String> = async {
        let (_, mut socket) = connect(
            port,
            &key,
            json!({"action":"stream","game":"Capture fixture","format": if clip.starts_with(b"FLV") {"flv"} else {"mov"}}),
        )
        .await?;
        let send = async {
            for packet in clip.chunks((clip.len() / 200).max(1)) {
                socket.write_all(packet).await.map_err(|e| e.to_string())?;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok::<_, String>(())
        };
        let verify = async {
            loop {
                let session = obs.game_session();
                if session["scene"] == "Android - Capture fixture"
                    && session["remote_capture"] == true
                    && session["capture_kind"] == kind
                    && session["available"] == true
                    && session["replay_active"] == true
                    && app
                        .state::<crate::ocr_coordinator::OcrCoordinator>()
                        .running_snapshot()["mode"]
                        == "auto"
                {
                    if window.is_visible().map_err(|e| e.to_string())?
                        || app.state::<crate::overlay::Overlay>().ready_for_line("Android - Capture fixture")
                    {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(40), async {
            tokio::try_join!(send, verify)
        })
        .await
        .map_err(|_| {
            format!(
                "Remote capture did not become ready: {}",
                obs.game_session()
            )
        })??;
        let replay = obs.save_replay(app).await?;
        if replay["savedReplayPath"].as_str().is_none_or(|file| !Path::new(file).is_file()) {
            return Err(format!("The recorder did not produce a replay: {replay}"));
        }
        let (feed, _) = connect(port, &key, feed_request.clone()).await?;
        if !feed["lines"]
            .as_array()
            .is_some_and(|lines| !lines.is_empty())
        {
            return Err("OCR dialogue did not reach the Android text feed".into());
        }
        verify_remote_overlay(app, &overlay, &window).await?;
        let snapshot_request = json!({"action":"snapshot","game":"Capture fixture"});
        let (frame, _) = connect(port, &key, snapshot_request).await?;
        if !frame["image"].as_str().is_some_and(|s| s.starts_with("data:image/jpeg;base64,"))
            || !frame["lines"].as_array().is_some_and(|rows| rows.iter().any(|r|
                r["id"].as_str().is_some_and(|id| id.starts_with("frame/")) && r["words"][0]["bounding_rect"]["x1"].is_number()))
        {
            return Err(format!("No selectable text in the remote screenshot: {}", frame["warning"]));
        }
        if frame["ocrSource"] != "auto" || !frame["capturedAt"].is_number() {
            return Err("The reader started another OCR scan after Auto OCR had processed the game.".into());
        }
        let fresh = json!({"action":"snapshot","game":"Capture fixture","fresh":true});
        let (preview, _) = connect(port, &key, fresh).await?;
        if let Some(id) = preview["pending"].as_str() {
            if preview["lines"] != json!([]) || preview["image"].as_str().is_none() {
                return Err("Pending screenshot included stale OCR or no image".into());
            }
            let result = json!({"action":"snapshot","game":"Capture fixture","frameId":id});
            let (read, _) = connect(port, &key, result).await?;
            if read["capturedAt"] != preview["capturedAt"] || !read["lines"].is_array() {
                return Err("Recognition did not match the frozen screenshot".into());
            }
        } else if preview["ocrSource"] != "auto" || !preview["image"].is_string() {
            return Err("Fresh screenshot was neither recognized nor pending".into());
        }
        let other_game = json!({"action":"snapshot","game":"Unshared game"});
        if connect(port, &key, other_game).await.is_ok() {
            return Err("A snapshot succeeded for a game the device was not sharing".into());
        }
        verify_remote_overlay(app, &overlay, &window).await?;
        drop(socket);
        if let Ok(term) = std::env::var("GSM_REMOTE_TEST_TERM") {
            let (lookup, _) = connect(port, &key, json!({"action":"lookup","text":term})).await?;
            if !lookup["entries"]
                .as_array()
                .is_some_and(|entries| entries.iter().any(|e| e["term"] == term))
            {
                return Err("The desktop dictionary did not return the fixture word".into());
            }
            let (rich, _) = connect(port, &key, json!({"action":"dictionary","text":term})).await?;
            let result = rich["results"].as_array().and_then(|rows| rows.first())
                .ok_or("The mobile dictionary popup received no results")?;
            if result["term"]["expression"] != term || !result["term"]["glossaries"].is_array() {
                return Err("The mobile dictionary entry has no headword or glossaries".into());
            }
            let stale = json!({"action":"mine","game":"Capture fixture","lineId":"missing-fixture-line",
                "text":term,"index":0,"reader":rich["reader"],"offset":0,"term":term,"reading":result["term"]["reading"]});
            if !connect(port, &key, stale).await.err().is_some_and(|error| error.contains("left the feed")) {
                return Err("Mining must resolve a real line in the requested game".into());
            }
        }
        Ok(replay)
    }
    .await;
    service_call(app, "obs.remote.forget", &[]).await?;
    let host = service_call(app, "obs.remote.status", &[]).await?;
    let new_port = host["port"]
        .as_u64()
        .ok_or("Remote listener did not resume")? as u16;
    if connect(new_port, &key, feed_request).await.is_ok() {
        return Err("A forgotten device could still read the text feed".into());
    }
    let replay = run?;
    if obs.current_scene(app).await?["id"] != original["id"] {
        return Err("Host did not restore the previous scene".into());
    }
    Ok(json!({"replay":replay,"restored":true}))
}
