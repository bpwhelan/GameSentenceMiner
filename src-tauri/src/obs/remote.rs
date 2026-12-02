#[path = "remote_preview.rs"]
mod preview;
#[path = "remote_reader.rs"]
mod reader;
use super::*;
use gsm_runtime::remote_capture::{self as wire, Request};
use tokio::{
    io::BufReader,
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinSet,
};

#[derive(Default)]
pub(super) struct Host {
    server: AsyncMutex<Option<Server>>,
    stream: AsyncMutex<()>,
    prompt: Arc<AsyncMutex<Option<Instant>>>,
    scene: Mutex<Option<String>>,
    reader: reader::Reader,
}

struct Server {
    settings: Value,
    stop: watch::Sender<bool>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl Host {
    pub(super) fn streaming(&self) -> bool {
        self.stream.try_lock().is_err()
    }
    pub(super) fn owns_scene(&self, id: &str) -> bool {
        self.scene.lock().unwrap().as_deref() == Some(id)
    }
}

impl Obs {
    pub(super) async fn stop_remote(&self) {
        let mut slot = self.0.remote.server.lock().await;
        if let Some(server) = slot.take() {
            server.stop.send_replace(true);
            let _ = server.task.await;
        }
    }

    pub(super) async fn remote_command(
        &self,
        app: &tauri::AppHandle,
        action: &str,
    ) -> Result<Value, String> {
        let mut slot = self.0.remote.server.lock().await;
        if (!cfg!(windows) && self.native_enabled()) || self.capture_tasks_stopping() {
            return Err("Select the OBS recorder to host a remote stream".into());
        }
        let trust = self.paths()?.base.join("remote-devices.json");
        if action == "forget" {
            if let Some(server) = slot.take() {
                server.stop.send_replace(true);
                let _ = server.task.await;
            }
            config::write_json(&trust, &json!({}))?;
        } else if action != "status" {
            return Err("Unknown remote capture setting".into());
        }
        if let Some(server) = slot.as_ref() {
            return Ok(server.settings.clone());
        }
        let port = if std::env::var_os("GSM_SMOKE_TEST").is_some() {
            0
        } else {
            wire::PORT
        };
        let listener = TcpListener::bind(("0.0.0.0", port))
            .await
            .map_err(|e| format!("Cannot listen for GSM Remote on port {port}: {e}"))?;
        let port = listener.local_addr().map_err(err)?.port();
        let address = std::net::UdpSocket::bind("0.0.0.0:0")
            .and_then(|socket| {
                // Route discovery does not send a packet.
                socket.connect("192.0.2.1:9")?;
                socket.local_addr()
            })
            .ok()
            .map(|addr| addr.ip().to_string());
        let settings = json!({"address":address,"port":port});
        let (stop, stopped) = watch::channel(false);
        let task =
            tauri::async_runtime::spawn(self.clone().listen_remote(app.clone(), listener, stopped));
        *slot = Some(Server {
            settings: settings.clone(),
            stop,
            task,
        });
        Ok(settings)
    }

    async fn listen_remote(
        self,
        app: tauri::AppHandle,
        listener: TcpListener,
        mut stopped: watch::Receiver<bool>,
    ) {
        let mut clients = JoinSet::new();
        loop {
            tokio::select! {
                biased;
                _ = stopped.changed() => break,
                Some(_) = clients.join_next(), if !clients.is_empty() => {}
                client = listener.accept(), if clients.len() < 12 => match client {
                    Ok((socket, _)) => {
                        let (obs, app, stop) = (self.clone(), app.clone(), stopped.clone());
                        clients.spawn(async move { obs.remote_client(&app, socket, stop).await });
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        }
        drop(listener);
        while clients.join_next().await.is_some() {}
    }

    async fn remote_client(
        &self,
        app: &tauri::AppHandle,
        socket: TcpStream,
        mut stopped: watch::Receiver<bool>,
    ) {
        let mut socket = BufReader::new(socket);
        let request = tokio::select! {
            _ = stopped.changed() => return,
            r = wire::request(&mut socket) => r,
        };
        let authorized = async {
            let (identity, request) = request?;
            self.authorize_remote(&socket, &identity, &request, &mut stopped)
                .await?;
            Ok::<_, String>((identity, request))
        }
        .await;
        let result = match authorized {
            Err(e) => Err(e),
            Ok((_, Request::Pair(_))) => Ok(json!({"paired":true})),
            Ok((identity, Request::Stream {
                scene,
                format,
                portrait,
            })) => {
                self.remote_stream(app, &mut socket, &identity, &scene, format, portrait, stopped)
                    .await;
                return;
            }
            Ok((_, Request::Feed(scene))) => remote_feed(app, &scene).await,
            Ok((identity, Request::Snapshot(scene))) => self.reader_snapshot(app, &identity, &scene).await,
            Ok((_, Request::Dictionary(text))) => tokio::select! {
                _ = stopped.changed() => return,
                r = crate::reader_service::remote_dictionary(app, &text, None) => r,
            },
            Ok((identity, Request::Mine {
                scene,
                line_id,
                text,
                term,
                reading,
                offset,
                reader,
                index,
            })) => {
                async {
                    let sentence = if line_id.starts_with("frame/") {
                        self.0.remote.reader.sentence(&identity, &scene, &line_id)?
                    } else {
                        let feed = remote_feed(app, &scene).await?;
                        feed["lines"].as_array()
                            .and_then(|rows| rows.iter().find(|row| row["id"] == line_id))
                            .and_then(|row| row["text"].as_str()).map(str::to_owned)
                            .ok_or("This line has left the feed. Open a current line to mine.")?
                    };
                    if offset > sentence.encode_utf16().count() {
                        return Err("This line has changed. Look up the word again.".into());
                    }
                    crate::reader_service::remote_dictionary(
                        app,
                        &text,
                        Some(json!({
                            "sentence":sentence, "scene":scene, "term":term, "reading":reading,
                            "offset":offset, "reader":reader, "index":index
                        })),
                    )
                    .await
                }
                .await
            }
            Ok((_, Request::Lookup(text))) => tokio::select! {
                _ = stopped.changed() => return,
                r = crate::reader_service::lookup_reader_dictionary(app, &text) => r,
            },
        };
        let _ = wire::reply(socket.get_mut(), result).await;
    }

    async fn authorize_remote(
        &self,
        socket: &BufReader<TcpStream>,
        identity: &str,
        request: &Request,
        stopped: &mut watch::Receiver<bool>,
    ) -> Result<(), String> {
        let path = self.paths()?.base.join("remote-devices.json");
        let mut devices = config::read_json(&path)?;
        let approved = devices
            .as_object_mut()
            .ok_or("Invalid approved device list")?;
        if approved.contains_key(identity) {
            return Ok(());
        }
        let Request::Pair(name) = request else {
            return Err("Connect from GSM Remote and approve this device on the desktop".into());
        };
        let mut gate = self
            .0
            .remote
            .prompt
            .clone()
            .try_lock_owned()
            .map_err(|_| "Another device is awaiting desktop approval")?;
        if gate.is_some_and(|when| Instant::now() < when) {
            return Err("Wait a few seconds before asking again".into());
        }
        let peer = socket.get_ref().peer_addr().map_err(err)?.ip();
        let description = format!("Allow {name} ({peer}) to stream games, read the text feed, look up words and mine Anki cards on this desktop? GSM will remember this device.");
        // A canceled socket cannot grant approval. Keep the single-dialog guard
        // until the native prompt closes, even if its requester has disconnected.
        let prompt = tauri::async_runtime::spawn(async move {
            let answer = rfd::AsyncMessageDialog::new()
                .set_title("GSM Remote connection request")
                .set_description(description)
                .set_buttons(rfd::MessageButtons::YesNo)
                .show()
                .await;
            *gate = Some(Instant::now() + Duration::from_secs(3));
            answer == rfd::MessageDialogResult::Yes
        });
        let mut closed = [0];
        let allowed = tokio::select! {
            biased;
            _ = stopped.changed() => return Err("Remote hosting stopped".into()),
            _ = socket.get_ref().peek(&mut closed) => return Err("Pairing canceled".into()),
            answer = tokio::time::timeout(Duration::from_secs(90), prompt) =>
                answer.map_err(|_| "Desktop approval timed out")?.map_err(err)?,
        };
        if !allowed {
            return Err("Desktop declined the connection".into());
        }
        approved.insert(identity.to_owned(), json!(name));
        config::write_json(&path, &devices)
    }

    async fn remote_native_stream(
        &self,
        app: &tauri::AppHandle,
        socket: &mut BufReader<TcpStream>,
        scene: &str,
        format: wire::Format,
        portrait: bool,
        mut stopped: watch::Receiver<bool>,
    ) {
        let setup = async {
            let listener = TcpListener::bind("127.0.0.1:0").await.map_err(err)?;
            let port = listener.local_addr().map_err(err)?.port();
            self.start_remote_native(app, scene, port, format.demuxer(), portrait)
                .await?;
            Ok::<_, String>(listener)
        }
        .await;
        match setup {
            Err(e) => {
                let _ = wire::reply(socket.get_mut(), Err(e)).await;
            }
            Ok(listener) => {
                if wire::reply(
                    socket.get_mut(),
                    Ok(json!({"scene":scene,"format":format.demuxer()})),
                )
                .await
                .is_ok()
                {
                    tokio::select! {
                        _ = stopped.changed() => {}
                        result = wire::relay(socket, listener) => if let Err(e) = result {
                            crate::desktop_log::warn(app, "remote-capture", e);
                        }
                    }
                }
                if let Err(e) = self.end_remote_native(app).await {
                    crate::desktop_log::warn(app, "remote-capture", e);
                }
            }
        }
    }

    async fn remote_stream(
        &self,
        app: &tauri::AppHandle,
        socket: &mut BufReader<TcpStream>,
        identity: &str,
        scene: &str,
        format: wire::Format,
        portrait: bool,
        mut stopped: watch::Receiver<bool>,
    ) {
        let Ok(_lease) = self.0.remote.stream.try_lock() else {
            let _ = wire::reply(
                socket.get_mut(),
                Err("Another remote stream is active".into()),
            )
            .await;
            return;
        };
        let _reader_session = self.0.remote.reader.begin(identity, scene);
        if self.native_enabled() {
            self.remote_native_stream(app, socket, scene, format, portrait, stopped)
                .await;
            return;
        }
        let mut media_input = None;
        let mut restore = None;
        let setup = async {
            let (endpoint, _) = self.paths()?.connection()?;
            let url = url::Url::parse(&endpoint).map_err(err)?;
            let host = url
                .host_str()
                .ok_or("Missing OBS host")?
                .trim_matches(['[', ']']);
            let mut addresses = tokio::net::lookup_host((host, 0)).await.map_err(err)?;
            if !addresses.any(|addr| addr.ip().is_loopback() || std::net::UdpSocket::bind(addr).is_ok())
            {
                return Err("Remote capture requires OBS on the same computer as GSM".into());
            }
            self.ensure_connection(app).await?;
            let _edit = self.0.scene_edit.lock().await;
            let mut listener = TcpListener::bind("127.0.0.1:0").await.map_err(err)?;
            let address = listener.local_addr().map_err(err)?;
            let previous = self.current_scene(app).await?;
            let scenes = self.scenes(app).await?;
            let existing = scenes.iter().find(|s| s["name"] == scene);
            let id = match existing {
                Some(s) => s["id"].as_str().ok_or("Missing OBS scene ID")?.to_owned(),
                None => {
                    let new = self.call(app, "CreateScene", json!({"sceneName": scene})).await?;
                    new["sceneUuid"].as_str().ok_or("Missing new OBS scene ID")?.to_owned()
                }
            };
            let browser_available = matches!(format, wire::Format::Flv) && self.call(app, "GetInputKindList", json!({})).await
                .ok().and_then(|v|v["inputKinds"].as_array().cloned()).is_some_and(|kinds|kinds.iter().any(|k| k == "browser_source"));
            let token = uuid::Uuid::new_v4().simple().to_string();
            let url = format!("http://{address}/{token}/");
            let legacy_name = format!("GSM Remote Media ({id})");
            let browser_name = format!("GSM Remote Live ({id})");
            let items = self.items(app, &id).await?;
            if !items.is_empty() && !items.iter().any(|i|
                (i["sourceName"] == legacy_name && i["inputKind"] == "ffmpeg_source")
                || (i["sourceName"] == browser_name && i["inputKind"] == "browser_source")) {
                return Err("This OBS scene is already in use. Choose another game title".into());
            }
            let canvas = self.call(app, "GetVideoSettings", json!({})).await?;
            if *stopped.borrow() {
                return Err("Remote hosting stopped".into());
            }
            if previous["id"] != id {
                restore = Some((id.clone(), previous["id"].clone()));
            }
            self.expect_scene(&id);
            *self.0.remote.scene.lock().unwrap() = Some(id.clone());
            self.call(app, "SetCurrentProgramScene", json!({"sceneUuid": id})).await?;
            self.refresh_session();
            let mut browser = browser_available;
            loop {
                let address = listener.local_addr().map_err(err)?;
                let (name, kind, settings) = if browser {
                    (&browser_name, "browser_source", json!({"url":url,"width":if portrait {720} else {1280},
                        "height":if portrait {1280} else {720},"fps":30,"reroute_audio":true,"shutdown":true,"restart_when_active":false}))
                } else {
                    (&legacy_name, "ffmpeg_source", json!({"is_local_file": false,"input":format!("tcp://{address}"),
                        "input_format":format.demuxer(),"ffmpeg_options":"probesize=2048 analyzeduration=1 fpsprobesize=0",
                        "seekable":false,"buffering_mb":0,"hw_decode":cfg!(windows),"restart_on_activate":true,"close_when_inactive":true}))
                };
                for other in items.iter().filter(|i| i["sceneItemEnabled"] != false && (
                    (browser && i["sourceName"] == legacy_name && i["inputKind"] == "ffmpeg_source") ||
                    (!browser && i["sourceName"] == browser_name && i["inputKind"] == "browser_source"))) {
                    self.call(app, "SetSceneItemEnabled", json!({"sceneUuid":id,
                        "sceneItemId":other["sceneItemId"],"sceneItemEnabled":false})).await?;
                }
                let (input, item) = if let Some(existing) = items.iter().find(|i| i["sourceName"] == *name && i["inputKind"] == kind) {
                    let input = existing["sourceUuid"].clone();
                    let item = existing["sceneItemId"].clone();
                    self.call(app,"SetInputSettings",json!({"inputUuid":input,"inputSettings":settings})).await?;
                    (input, item)
                } else {
                    let new = self.call(app,"CreateInput",json!({"sceneUuid":id,"inputName":name,"inputKind":kind,
                        "inputSettings":settings,"sceneItemEnabled":true})).await?;
                    (new["inputUuid"].clone(), new["sceneItemId"].clone())
                };
                media_input = Some((input.clone(),browser));
                self.call(app,"SetSceneItemEnabled",json!({"sceneUuid":id,"sceneItemId":item,"sceneItemEnabled":true})).await?;
                self.call(app,"SetSceneItemTransform",json!({"sceneUuid":id,"sceneItemId":item,"sceneItemTransform":{
                    "boundsType":"OBS_BOUNDS_SCALE_INNER","alignment":5,"positionX":0,"positionY":0,
                    "boundsWidth":canvas["baseWidth"],"boundsHeight":canvas["baseHeight"]}})).await?;
                if !browser { return Ok((listener,None)); }
                if let Some(sink) = preview::connect(&listener,&token).await {
                    return Ok((listener,Some(sink)));
                }
                // Older OBS browser runtimes may lack a WebCodecs decoder.
                self.call(app,"SetSceneItemEnabled",json!({"sceneUuid":id,"sceneItemId":item,"sceneItemEnabled":false})).await?;
                self.clear_remote_input(app,&input,true).await?;
                // Keep Chromium preconnections away from the media decoder socket.
                listener = TcpListener::bind("127.0.0.1:0").await.map_err(err)?;
                browser = false;
            }
        }.await;
        match setup {
            Ok((listener, browser)) => {
                if wire::reply(
                    socket.get_mut(),
                    Ok(json!({"scene":scene,"format":format.demuxer()})),
                )
                .await
                .is_ok()
                {
                    let forward = async {
                        if let Some(sink) = browser {
                            wire::relay_to(socket, sink).await
                        } else {
                            wire::relay(socket, listener).await
                        }
                    };
                    tokio::select! {
                        _ = stopped.changed() => {}
                        result = forward => if let Err(e) = result { crate::desktop_log::warn(app, "remote-capture", e); }
                    }
                }
            }
            Err(e) => {
                let _ = wire::reply(socket.get_mut(), Err(e)).await;
            }
        }
        let _edit = self.0.scene_edit.lock().await;
        if let Some((id, previous)) = restore {
            if self.current_scene(app).await.is_ok_and(|s| s["id"] == id) {
                if let Err(e) = self
                    .call(app, "SetCurrentProgramScene", json!({"sceneUuid":previous}))
                    .await
                {
                    crate::desktop_log::warn(app, "remote-capture", e);
                }
            }
        }
        if let Some((input, browser)) = media_input {
            if let Err(e) = self.clear_remote_input(app, &input, browser).await {
                crate::desktop_log::warn(app, "remote-capture", e);
            }
        }
        *self.0.remote.scene.lock().unwrap() = None;
        self.refresh_session();
    }
    async fn clear_remote_input(
        &self,
        app: &tauri::AppHandle,
        input: &Value,
        browser: bool,
    ) -> Result<(), String> {
        let settings = if browser {
            json!({"url":"about:blank"})
        } else {
            json!({"is_local_file":true,"local_file":"","input":""})
        };
        self.call(
            app,
            "SetInputSettings",
            json!({"inputUuid":input,"inputSettings":settings}),
        )
        .await?;
        Ok(())
    }
}

async fn remote_feed(app: &tauri::AppHandle, scene: &str) -> Result<Value, String> {
    let live = app
        .state::<crate::text_intake::Intake>()
        .recent_scene_text(scene);
    if live.len() == 40 {
        return Ok(json!({"lines":live}));
    }
    let history =
        match crate::reader_service::reader_history(app, Some(json!({"scene":scene,"limit":40})))
            .await
        {
            Ok(page) => page,
            Err(_) if !live.is_empty() => return Ok(json!({"lines":live})),
            Err(err) => return Err(err),
        };
    let live_ids: std::collections::HashSet<_> =
        live.iter().filter_map(|r| r["id"].as_str()).collect();
    let mut lines: Vec<_> = history["lines"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["id"].as_str().is_some_and(|id| !live_ids.contains(id)))
        .cloned()
        .collect();
    lines.drain(..lines.len().saturating_sub(40 - live.len()));
    lines.extend(live);
    Ok(json!({"lines":lines}))
}
