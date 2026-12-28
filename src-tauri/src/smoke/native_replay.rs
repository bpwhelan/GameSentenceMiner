use super::*;

async fn wait_for_fixture(app: &AppHandle, title: &str) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let catalog = service_call(app, "obs.native.sources", &[]).await?;
        if let Some(source) = catalog["sources"]
            .as_array()
            .and_then(|s| s.iter().find(|v| v["name"] == title && v["on_screen"] == true))
        {
            return Ok(source.clone());
        }
        if Instant::now() > deadline {
            return Err("Fixture window missing from native sources".into());
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Exercise live handoffs and verify that each selection survives a later launch.
pub(super) async fn run(app: &AppHandle) -> Result<Value, String> {
    let phase = std::env::var("GSM_SMOKE_PHASE").unwrap_or_default();
    let prefs = service_call(app, "obs.native.preference", &[]).await?;
    let active = phase != "restored";
    if prefs != json!({"enabled":active,"active":active}) {
        return Err(format!("Unexpected capture preference: {prefs}"));
    }
    if phase == "default" {
        let obs = app.state::<crate::obs::Obs>();
        obs.launch_on_startup(app).await?;
        if !obs.startup_config()?.is_null()
            || service_call(app, "obs.ensureInstalledAndLaunch", &[]).await?["status"] != "skipped"
        {
            return Err("Native capture did not skip OBS setup".into());
        }
        for enabled in [false, true] {
            let next = service_call(app, "obs.native.setEnabled", &[json!(enabled)]).await?;
            if next != json!({"active": enabled, "enabled": enabled})
                || service_call(app, "obs.native.sources", &[]).await.is_ok() != enabled
            {
                return Err(format!("Live recorder switch failed: {next}"));
            }
        }
        return Ok(prefs);
    }
    if phase == "restored" {
        if service_call(app, "obs.native.sources", &[]).await.is_ok() {
            return Err("Capture worker was accessible with OBS selected".into());
        }
        let scenes = crate::desktop_services::paths_for(app)
            .active
            .join("obs-studio/config/obs-studio/basic/scenes/Untitled.json");
        let saved = gsm_settings::read_object(&scenes)?;
        if saved["current_program_scene"] != "Renamed fixture"
            || !saved["sources"].as_array().is_some_and(|v| {
                v.iter()
                    .any(|s| s["id"] == "scene" && s["name"] == "Renamed fixture")
            })
        {
            return Err("The game was missing from the restored OBS collection".into());
        }
        return Ok(prefs);
    }
    // Only capture this synthetic window, including when unrelated apps are open.
    let title = format!("GSM Replay Fixture {}", std::process::id());
    let overlay_data = overlay_data_path(app);
    let open_fixture = |label: &str| {
        let builder = apply_shared_webview_options(
            WebviewWindowBuilder::new(
                app,
                label,
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title(&title)
            .window_classname(format!("GsmReplayFixture{}", std::process::id()))
            .inner_size(400., 240.)
            .visible(true),
        );
        let win = apply_profile_data_directory(builder, &overlay_data)?
            .build()
            .map_err(|e| e.to_string())?;
        win.eval("document.body.style.background='#4080b0';document.body.textContent='GSM replay fixture'")
            .map_err(|e| e.to_string())?;
        Ok::<_, String>(win)
    };
    let win = open_fixture("gsm-replay-fixture")?;
    let fixture = wait_for_fixture(app, &title).await?;
    let source = &fixture["id"];
    let id = source.as_str().ok_or("Missing fixture identity")?;
    let handle = id
        .split(':')
        .nth(2)
        .ok_or("Missing window handle")?
        .trim_start_matches("0x");
    let hwnd = u64::from_str_radix(handle, 16).map_err(|e| e.to_string())?;
    let class = fixture["window_class"].as_str().ok_or("Missing fixture window class")?;
    let selector = format!("{title}:{class}:gsm-desktop.exe");
    let added = "Library fixture";
    let inactive = "Inactive window match fixture";
    for name in [inactive, added] {
        service_call(
            app,
            "obs.createScene",
            &[json!({"title":title,"sceneName":name,"targetKind":"window",
                "value":format!("window:{hwnd}:{}",std::process::id()),"captureMode":"window_capture",
                "captureValues":{"window_capture":selector,"game_capture":selector}})],
        )
        .await?;
    }
    let list_options = [json!({"includeWindowMatch":true})];
    let games = service_call(app, "obs.getScenes", &list_options).await?;
    let scene = games
        .as_array()
        .and_then(|rows| rows.iter().find(|s| s["name"] == added))
        .ok_or("Game not in the shared list")?;
    let other = games.as_array().unwrap().iter().find(|s| s["name"] == inactive)
        .ok_or("Inactive game missing from the shared list")?;
    let update = json!({"game":other["id"],"priority":"title","previousMatch":other["windowMatch"]});
    let capture = service_call(app, "obs.native.setMatchPriority", &[update]).await?;
    let updated = service_call(app, "obs.getScenes", &list_options).await?;
    if capture["game"] != scene["id"] || capture["running"] != true
        || capture["windowMatch"] != scene["windowMatch"]
        || !updated.as_array().unwrap().iter().any(|s| {
            s["id"] == other["id"] && s["windowMatch"]["priority"] == "title"
        })
    {
        return Err("Updating an inactive game's window match affected the active capture or did not persist".into());
    }
    service_call(
        app,
        "obs.renameScene",
        &[json!({"sceneUuid":scene["id"],"newSceneName":"Renamed fixture"})],
    )
    .await?;
    service_call(
        app,
        "obs.switchScene.id",
        std::slice::from_ref(&scene["id"]),
    )
    .await?;
    let obs = app.state::<crate::obs::Obs>();
    let session = obs.game_session();
    if !obs.is_replay_buffer_active()
        || session["scene"] != "Renamed fixture"
        || session["target_id"].as_u64().is_none()
    {
        return Err(format!(
            "Native capture identity was not published: {session}"
        ));
    }
    let game = &scene["id"];
    let rule_state = service_call(app, "scene-switcher.getState", std::slice::from_ref(game)).await?;
    if rule_state["migrationReady"] != true || rule_state["rule"]["sceneUuid"] != *game {
        return Err(format!("Missing native scene switcher rule: {rule_state}"));
    }
    service_call(app, "obs.native.stop", &[]).await?;
    // With the recorder stopped, the foreground hook must still publish both
    // sides of a minimize/restore before the one-second capture poll.
    let mut sessions = obs.subscribe_game_session();
    for minimized in [true, false, true, false] {
        let start = Instant::now();
        if minimized {
            win.minimize().map_err(|e| e.to_string())?;
        } else {
            win.unminimize().map_err(|e| e.to_string())?;
            win.set_focus().map_err(|e| e.to_string())?;
        }
        // Windows can restore the fixture without granting it foreground focus.
        let expected = || {
            if minimized {
                "minimized"
            } else if crate::window_platform::is_capture_target_focused(hwnd) {
                "active"
            } else {
                "background"
            }
        };
        let observed = matches!(tokio::time::timeout(Duration::from_millis(500), sessions.wait_for(|state| {
            state["target_id"] == hwnd && state["window_state"]["data"] == expected()
                && state["available"] == !minimized
        })).await, Ok(Ok(_)));
        let expected = expected();
        if !observed {
            let catalog = service_call(app, "obs.native.sources", &[]).await?;
            let fixture = catalog["sources"].as_array().and_then(|s| s.iter().find(|s| s["id"] == *source));
            return Err(format!("Did not publish {expected} promptly for {fixture:?}: {}", obs.game_session()));
        }
        eprintln!("[smoke] Window hook published {expected} in {:?}", start.elapsed());
    }
    // The hook fires before the restored window necessarily reappears in EnumWindows.
    if &wait_for_fixture(app, &title).await?["id"] != source {
        return Err("Restoring the fixture changed its window identity".into());
    }
    service_call(app, "obs.native.start", &[]).await?;
    let preview = |full| json!({"game":game,"fullSource":full});
    let full = service_call(app, "obs.native.capturePreview", &[preview(true)]).await?;
    let crop = json!({"x":40,"y":32,"width":128,"height":96,
        "reference_width":full["width"],"reference_height":full["height"]});
    service_call(
        app,
        "obs.native.setCrop",
        &[json!({"game":game,"source":source,"crop":crop})],
    )
    .await?;
    let output = service_call(app, "obs.native.capturePreview", &[preview(false)]).await?;
    let screenshot = image::load_from_memory(&obs.clipboard_screenshot(app).await?)
        .map_err(|e| e.to_string())?;
    if output["width"] != 128
        || output["height"] != 96
        || output["crop"] != crop
        || (screenshot.width(), screenshot.height()) != (128, 96)
    {
        return Err("Preview and screenshot must match the saved output crop".into());
    }
    let editor = service_call(app, "obs.native.capturePreview", &[preview(true)]).await?;
    if editor["width"] != full["width"] || editor["height"] != full["height"] {
        return Err("Editing a saved crop must show the full source".into());
    }
    let ocr = image::load_from_memory(
        &obs.area_screenshot_for(app, "Renamed fixture")
            .await
            .ok_or("Missing OCR area image")?,
    )
    .map_err(|e| e.to_string())?;
    if editor["width"] != ocr.width() || editor["height"] != ocr.height() {
        return Err("OCR area coordinates must still refer to the original source".into());
    }
    let mut outside = crop.clone();
    outside["x"] = full["width"].clone();
    if service_call(
        app,
        "obs.native.setCrop",
        &[json!({"game":game,"source":source,
        "previousCrop":crop,"crop":outside})],
    )
    .await
    .is_ok()
    {
        return Err("An out-of-bounds crop was accepted".into());
    }
    let identity = service_call(app, "texthook.getActiveCapture", &[]).await?;
    let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let filename = current_exe.file_name().and_then(|name| name.to_str());
    if identity["exeName"].as_str() != filename
        || identity["pid"] != std::process::id()
        || identity["windowTitle"] != title
    {
        return Err(format!(
            "Text Hook returned the wrong capture window identity: {identity}"
        ));
    }
    // Another window in this process can be foreground. Read the selected handle's new caption.
    let new_title = format!("{title} — Chapter 2");
    win.set_title(&new_title).map_err(|e| e.to_string())?;
    let suggestion = service_call(app, "scene-switcher.suggestRule", std::slice::from_ref(game)).await?;
    if suggestion["windowTitle"] != new_title || suggestion["executableName"].as_str() != filename {
        return Err(format!("Wrong live title in the scene switcher: {suggestion}"));
    }
    win.set_title(&title).map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_secs(3)).await;
    // This is the same method used by the Anki and Text Feed pipelines.
    let replay = match crate::mining::save_mining_replay(app, true).await {
        Ok(saved) => saved.path,
        Err(error) => {
            let state = service_call(app, "obs.native.state", &[]).await?;
            return Err(format!("{error} ({})", state["error"]));
        }
    };
    if !replay.starts_with(crate::desktop_services::paths_for(app).active) || !replay.is_file() {
        return Err("Missing replay in the isolated profile".into());
    }
    let view = service_call(app, "obs.native.stop", &[]).await?;
    if view["running"] != false || obs.is_replay_buffer_active() {
        return Err("Capture did not stop".into());
    }
    // Use the OCR tab's saved setting and the normal launcher with the replay buffer stopped.
    service_call(app, "settings.saveSceneLaunchProfile", &[json!({
        "scene":{"id":game,"name":"Renamed fixture"}, "ocrMode":"manual", "textHookMode":"none"
    })]).await?;
    crate::auto_launcher::AutoLauncher::start(app);
    let ocr = app.state::<crate::ocr_coordinator::OcrCoordinator>();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let status = ocr.running_snapshot();
        if status == json!({"isRunning":true,"mode":"manual","source":"auto"}) {
            break;
        }
        if Instant::now() >= deadline {
            return Err(format!("Manual OCR did not autostart for native capture: {status}"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    crate::auto_launcher::AutoLauncher::stop(app);
    crate::ocr_coordinator::stop_ocr_sync(app, "smoke-complete", None);
    let saved = service_call(app, "scene-switcher.suggestRule", std::slice::from_ref(game)).await?;
    if saved["windowTitle"] != title {
        return Err(format!("Missing saved title in the stopped scene: {saved}"));
    }
    service_call(
        app,
        "obs.native.setCrop",
        &[json!({"game":game,"source":source,"previousCrop":crop,"crop":null})],
    )
    .await?;
    let reset = service_call(app, "obs.native.capturePreview", &[preview(false)]).await?;
    if reset["width"] != full["width"] || !reset["crop"].is_null() || obs.is_replay_buffer_active()
    {
        return Err(
            "Resetting a stopped capture must restore the full frame and leave it paused".into(),
        );
    }
    let priority = |mode: &str| json!({"game":game,"priority":mode});
    service_call(app, "obs.native.setMatchPriority", &[priority("title")]).await?;
    win.set_title(&new_title).map_err(|e| e.to_string())?;
    if service_call(app, "obs.native.capturePreview", &[preview(false)]).await.is_ok() {
        return Err("An exact-title preview followed a renamed window".into());
    }
    service_call(app, "obs.native.setMatchPriority", &[priority("class")]).await?;
    let matched = service_call(app, "obs.native.capturePreview", &[preview(false)]).await?;
    if &matched["source"] != source || obs.is_replay_buffer_active() {
        return Err("Class matching did not recover the paused fixture window".into());
    }
    // The profile has a five-second buffer. Losing its window must leave the
    // replay available through the grace period, then stop and re-arm on reopen.
    service_call(app, "obs.native.start", &[]).await?;
    win.destroy().map_err(|e| e.to_string())?;
    let closed = Instant::now();
    let mut buffered_without_window = false;
    while obs.is_replay_buffer_active() {
        buffered_without_window |= obs.game_session()["active"] == false;
        if closed.elapsed() > Duration::from_secs(18) {
            return Err("Native replay kept recording after the no-output grace period".into());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !buffered_without_window || closed.elapsed() < Duration::from_millis(5500) {
        return Err("Closing the game discarded its buffered replay before the OBS grace period".into());
    }
    let _reopened = open_fixture("gsm-replay-reopened")?;
    let deadline = Instant::now() + Duration::from_secs(15);
    while !obs.is_replay_buffer_active() {
        if Instant::now() > deadline {
            return Err(format!("Reopening the capture window did not resume replay: {}", obs.game_session()));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let next = service_call(app, "obs.native.setEnabled", &[json!(false)]).await?;
    if next != json!({"active":false,"enabled":false}) || obs.is_replay_buffer_active()
        || obs.game_session()["connection"] == "native-replay"
        || service_call(app, "obs.native.sources", &[]).await.is_ok()
    {
        return Err("Switching to OBS left the native recorder active".into());
    }
    obs.shutdown_mining(app).await?;
    Ok(json!({"game":title,"replay":replay}))
}
