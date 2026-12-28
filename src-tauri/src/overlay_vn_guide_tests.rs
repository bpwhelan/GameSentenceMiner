use super::*;

async fn setup(mode: &str) -> (tempfile::TempDir, VnGuideController, Map<String, Value>) {
    let dir = tempfile::tempdir().unwrap();
    let game = dir.path().join("game");
    fs::create_dir(&game).unwrap();
    fs::write(
        game.join("guide.json"),
        json!({"title":"Test Game","routes":[
            {"id":"one","title":"Route One","reviewed":true},
            {"id":"two","title":"Route Two"}
        ]})
        .to_string(),
    )
    .unwrap();
    let route = json!([{"simpleJp":"大丈夫"},{"simpleJp":"セーブ1"},
        {"simpleJp":"進む"},{"simpleJp":"セーブ1にロード"}]);
    for id in ["one", "two"] {
        fs::write(game.join(format!("route_{id}.json")), route.to_string()).unwrap();
    }
    let settings = json!({"vnGuideEnabled":true,"vnGuideUrl":game.to_string_lossy(),
        "vnGuideMode":mode,"vnGuideAutoAdvance":true})
    .as_object()
    .unwrap()
    .clone();
    let mut ctrl = VnGuideController::new(crate::test_http_client(), dir.path());
    let state = ctrl.configure(&settings, false).await;
    assert_eq!(state["error"], "");
    (dir, ctrl, settings)
}

fn frame(texts: &[&str], id: &str) -> Value {
    json!({"type":"word_coordinates","is_final":true,"line_id":id,"presence_id":id,
        "data":texts.iter().enumerate().map(|(i,text)|json!({"text":text,
            "bounding_rect":{"x1":0.4,"x3":0.6,"y1":0.3+i as f64*0.13,"y3":0.33+i as f64*0.13}
        })).collect::<Vec<_>>()})
}

fn detect(ctrl: &mut VnGuideController) {
    ctrl.observe(&frame(&["大丈夫", "やめよう"], "first-menu"));
    assert_eq!(ctrl.snapshot()["detected"], true);
}

#[tokio::test]
async fn eve_chains_navigate_as_cards_and_resume_at_the_saved_source_row() {
    let (dir, mut ctrl, settings) = setup("always").await;
    let game = dir.path().join("game");
    fs::write(
        game.join("guide.json"),
        json!({
            "title": "EVE burst error", "routes": [{"id":"one","title":"小次郎編"}]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        game.join("route_one.json"),
        json!([
            "見る・調べる",
            "あたりの様子",
            "茜",
            "カメラ",
            "話す",
            "茜 ×5",
            "移動する",
            "外に出る",
            "移動する",
            "桂木探偵事務所",
            "移動する",
            "桂木探偵事務所",
            "まりな編にサイトチェンジ"
        ])
        .to_string(),
    )
    .unwrap();
    let first = ctrl.configure(&settings, true).await;
    assert_eq!(
        first["text"],
        "見る・調べる\n• あたりの様子\n• 茜\n• カメラ"
    );
    assert_eq!(first["chainEndIndex"], 3);
    let (talk, _) = ctrl.command("next", None, &settings).await;
    assert_eq!(talk["text"], "話す\n• 茜 ×5");
    let (travel, _) = ctrl.command("next", None, &settings).await;
    assert_eq!(
        travel["text"],
        "移動する → 外に出る → 桂木探偵事務所 → 桂木探偵事務所"
    );
    assert_eq!(travel["startIndex"], 6);
    assert_eq!(travel["chainEndIndex"], 11);
    let (jumped, _) = ctrl.command("jump", Some(&json!(9)), &settings).await;
    assert_eq!(jumped["text"], "移動する → 桂木探偵事務所 → 桂木探偵事務所");
    let mut reopened = VnGuideController::new(crate::test_http_client(), dir.path());
    let saved = reopened.configure(&settings, false).await;
    assert_eq!(saved["index"], 9);
    assert_eq!(saved["text"], jumped["text"]);
    let (switch, _) = reopened.command("next", None, &settings).await;
    assert_eq!(switch["text"], "まりな編にサイトチェンジ");
    assert!(switch["chainEndIndex"].is_null());
    let (back, _) = reopened.command("back", None, &settings).await;
    assert_eq!(back["text"], travel["text"]);
}

#[test]
fn eve_grouping_stops_at_saves_loads_and_standalone_commands() {
    let steps = validate_route(&json!([
        "セーブ1",
        "考える",
        "孔の事",
        "茜の事",
        "セーブ1にロード",
        "聞く",
        "依頼のこと ×5",
        "話す ×3",
        "移動する",
        "見る・調べる",
        "移動",
        "倉庫街",
        "移動する",
        "学校に入る"
    ]))
    .unwrap();
    let other = GuideTracker::new(steps.clone(), 0, "Other game");
    assert!(other.chains.is_empty());
    let mut eve = GuideTracker::new(steps, 0, "EVE burst error");
    assert_eq!(eve.chains, [1..4, 5..7, 10..14]);
    assert_eq!(eve.start_index(), 0);
    assert_eq!(eve.save_instructions(), ["セーブ1"]);
    eve.next();
    assert_eq!(eve.current().unwrap().kind, "load");
    eve.back();
    assert_eq!(eve.index, 1);
    eve.jump(14).unwrap();
    assert!(eve.complete());
    eve.back();
    assert_eq!(eve.index, 10);
}

#[test]
fn eve_repeated_talk_menus_preserve_every_name_and_repeat_count() {
    let steps = validate_route(&json!([
        "話す",
        "茜",
        "話す",
        "桂木 ×6",
        "話す",
        "茜",
        "話す ×3"
    ]))
    .unwrap();
    let eve = GuideTracker::new(steps, 0, "EVE burst error");
    assert_eq!(eve.chains.len(), 1);
    assert_eq!(eve.chains[0], 0..6);
    assert_eq!(
        eve_commands::instruction(&eve.steps, &eve.chains[0], 0),
        "話す\n• 茜\n• 桂木 ×6\n• 茜"
    );
}

#[tokio::test]
async fn eve_ocr_advances_a_single_source_row_inside_the_visible_command() {
    let (_dir, mut ctrl, _) = setup("always").await;
    ctrl.tracker = Some(GuideTracker::new(
        validate_route(&json!(["話す", "本部長", "真弥子", "移動する", "外に出る"])).unwrap(),
        0,
        "EVE burst error",
    ));
    ctrl.set_available(true, None);
    ctrl.observe(&frame(&["話す", "考える"], "menu"));
    assert_eq!(ctrl.snapshot()["detected"], true);
    ctrl.observe(&frame(&["新しい会話"], "dialogue"));
    let state = ctrl.snapshot();
    assert_eq!(state["index"], 1);
    assert_eq!(state["text"], "話す\n• 本部長\n• 真弥子");
    assert!(state["loggedChoice"].is_null());
    ctrl.observe(&frame(&["移動する", "見る・調べる"], "other-actions"));
    assert_eq!(ctrl.snapshot()["index"], 1);
}

fn advance_choice(ctrl: &mut VnGuideController) {
    ctrl.tracker
        .as_mut()
        .unwrap()
        .armed
        .as_mut()
        .unwrap()
        .since_ms = now_ms() - 1500;
    ctrl.observe(&frame(&["新しい会話"], "dialogue"));
    assert_eq!(ctrl.snapshot()["index"], 2);
}

#[tokio::test]
async fn exact_current_ocr_row_opens_the_guide_even_without_menu_evidence() {
    let (_dir, mut ctrl, _) = setup("auto").await;
    ctrl.set_available(true, None);
    let steps = validate_route(&json!([{"simpleJp":"言えない"},{"simpleJp":"進む"}])).unwrap();
    let row = |text, x1, y1, x3, y3| {
        json!({"text":text, "bounding_rect":{"x1":x1,"y1":y1,"x3":x3,"y3":y3}})
    };
    let choice = row("1.言えない", 0.43, 0.854, 0.565, 0.898);
    let other = row("2/まあ……色々と", 0.392, 0.905, 0.604, 0.947);
    for (data, menu) in [
        (vec![choice.clone(), other], true),
        (vec![choice.clone()], false),
        (vec![row("1言えない", 0.43, 0.854, 0.565, 0.898)], false),
        (vec![row("言えない", 0.35, 0.7, 0.65, 0.85)], false),
        (vec![choice, row("言えない", 0.06, 0.1, 0.15, 0.14)], false),
    ] {
        ctrl.tracker = Some(GuideTracker::new(steps.clone(), 0, "Test Game"));
        ctrl.observe(&json!({"type":"word_coordinates","native_layout":true,"is_final":true,
            "line_id":"choice","data":data}));
        let state = ctrl.snapshot();
        assert_eq!(state["detected"], true, "{data:?}");
        assert_eq!(state["visible"], true);
        assert_eq!(state["index"], 0);
        ctrl.observe(&frame(&["次の会話"], "dialogue"));
        assert_eq!(ctrl.snapshot()["index"], usize::from(menu), "{data:?}");
        ctrl.observe(&frame(&["その後の会話"], "later"));
        assert_eq!(ctrl.snapshot()["index"], usize::from(menu));
    }
}

#[tokio::test]
async fn choice_click_through_follows_live_detection_and_opt_out() {
    let (_dir, mut ctrl, mut settings) = setup("hotkey").await;
    ctrl.set_available(true, None);
    assert_eq!(ctrl.snapshot()["choiceClickThrough"], false);
    detect(&mut ctrl);
    assert_eq!(ctrl.snapshot()["visible"], false);
    assert_eq!(ctrl.snapshot()["choiceClickThrough"], true);
    settings.insert("vnGuideClickThroughOnChoice".into(), json!(false));
    assert_eq!(ctrl.configure(&settings, false).await["choiceClickThrough"], false);
    settings.remove("vnGuideClickThroughOnChoice");
    assert_eq!(ctrl.configure(&settings, false).await["choiceClickThrough"], true);
    ctrl.set_available(false, None);
    ctrl.set_available(true, None);
    assert_eq!(ctrl.snapshot()["choiceClickThrough"], false);
    detect(&mut ctrl);
    assert_eq!(ctrl.snapshot()["choiceClickThrough"], true);
    advance_choice(&mut ctrl);
    assert_eq!(ctrl.snapshot()["choiceClickThrough"], false);
}

#[tokio::test]
async fn hotkey_mode_never_reveals_automatically() {
    let (_dir, mut ctrl, settings) = setup("hotkey").await;
    ctrl.set_available(true, None);
    detect(&mut ctrl);
    assert_eq!(
        ctrl.snapshot()["visible"],
        false,
        "detection is not a hotkey"
    );
    ctrl.command("jump", Some(&json!(1)), &settings).await;
    assert_eq!(ctrl.snapshot()["visible"], false);
    assert_eq!(ctrl.snapshot()["saveNotice"], false);
    ctrl.command("jump", Some(&json!(3)), &settings).await;
    assert_eq!(
        ctrl.snapshot()["visible"],
        false,
        "load instructions also wait for a hotkey"
    );
    ctrl.command("toggle", None, &settings).await;
    assert_eq!(ctrl.snapshot()["visible"], true);
}

#[tokio::test]
async fn window_titles_and_capture_heartbeats_do_not_cancel_manual_guide_previews() {
    for action in ["toggle", "next"] {
        let (_dir, mut ctrl, settings) = setup("auto").await;
        ctrl.set_available(true, Some("Muv-Luv EXTRA"));
        ctrl.command(action, None, &settings).await;
        let before = ctrl.snapshot();
        assert_eq!(before["visible"], true);
        for title in ["Muv-Luv - AGES 7.0", "Muv-Luv - AGES 7.0 - Power Save Mode"] {
            ctrl.observe(&json!({"type":"window_state","data":"active","game":title}));
            ctrl.set_available(true, Some("Muv-Luv EXTRA"));
            let after = ctrl.snapshot();
            assert_eq!(
                after["visible"], true,
                "{action} preview was cancelled by a title update"
            );
            assert_eq!(after["index"], before["index"]);
        }
        // Minimizing suspends the preview; returning to the same scene restores it.
        ctrl.set_available(false, None);
        assert_eq!(ctrl.snapshot()["visible"], false);
        ctrl.set_available(true, Some("Muv-Luv EXTRA"));
        assert_eq!(ctrl.snapshot()["visible"], true);
        // An actual scene switch still invalidates the old preview.
        ctrl.set_available(true, Some("Another game"));
        assert!(!ctrl.peek);
    }
}

#[tokio::test]
async fn window_title_updates_preserve_an_armed_choice() {
    let (_dir, mut ctrl, _settings) = setup("auto").await;
    ctrl.set_available(true, Some("Muv-Luv EXTRA"));
    detect(&mut ctrl);
    ctrl.observe(&json!({"type":"window_state","data":"active","game":"Muv-Luv - AGES 7.0"}));
    ctrl.set_available(true, Some("Muv-Luv EXTRA"));
    assert_eq!(ctrl.snapshot()["detected"], true);
    advance_choice(&mut ctrl);
}

#[tokio::test]
async fn save_notice_waits_for_capture_and_is_only_automatic() {
    let (_dir, mut ctrl, settings) = setup("auto").await;
    ctrl.command("jump", Some(&json!(1)), &settings).await;
    assert_eq!(
        ctrl.save_notice_until, None,
        "do not spend the notice while no game is available"
    );
    ctrl.set_available(true, None);
    assert_eq!(ctrl.snapshot()["saveNotice"], true);
    ctrl.save_notice_until = Some(now_ms() - 1);
    assert!(
        ctrl.set_available(true, None),
        "expiry must publish a hide without new game text"
    );
    assert_eq!(ctrl.snapshot()["visible"], false);
    let mut always = settings.clone();
    always.insert("vnGuideMode".into(), json!("always"));
    ctrl.configure(&always, false).await;
    ctrl.command("jump", Some(&json!(1)), &always).await;
    assert_eq!(ctrl.snapshot()["visible"], true);
    assert_eq!(
        ctrl.snapshot()["saveNotice"],
        false,
        "Always shows the actual choice and its save reminder"
    );
}

#[tokio::test]
async fn expired_confirmation_does_not_expose_the_next_choice_or_skip_it() {
    for mode in ["auto", "hotkey"] {
        let (_dir, mut ctrl, settings) = setup(mode).await;
        ctrl.set_available(true, None);
        ctrl.command("toggle", None, &settings).await;
        detect(&mut ctrl);
        advance_choice(&mut ctrl);
        assert_eq!(ctrl.snapshot()["loggedChoice"], "大丈夫");
        ctrl.logged_until = now_ms() - 1;
        assert!(ctrl.set_available(true, None));
        assert_eq!(
            ctrl.snapshot()["visible"],
            false,
            "confirmation expiry must hide previews too"
        );
        ctrl.command("next", None, &settings).await;
        assert_eq!(
            ctrl.snapshot()["index"],
            2,
            "Next reveals the pending step before advancing"
        );
        assert_eq!(ctrl.snapshot()["loggedChoice"], Value::Null);
        assert_eq!(ctrl.snapshot()["visible"], true);
    }
}

#[tokio::test]
async fn dismissed_choice_does_not_suppress_the_next_menu() {
    let (_dir, mut ctrl, settings) = setup("auto").await;
    ctrl.set_available(true, None);
    detect(&mut ctrl);
    ctrl.command("hide", None, &settings).await;
    ctrl.observe(&frame(&["大丈夫", "やめよう"], "first-menu"));
    assert_eq!(ctrl.snapshot()["visible"], false);
    advance_choice(&mut ctrl);
    ctrl.observe(&frame(&["進む", "戻る"], "next-menu"));
    assert_eq!(ctrl.snapshot()["visible"], true);
    assert_eq!(ctrl.snapshot()["saveInstructions"], json!(["セーブ1"]));
}

#[tokio::test]
async fn suspended_choice_is_reported_as_remembered() {
    let (_dir, mut ctrl, _settings) = setup("auto").await;
    ctrl.set_available(true, None);
    detect(&mut ctrl);
    ctrl.set_available(false, None);
    ctrl.set_available(true, None);
    assert_eq!(ctrl.snapshot()["rememberedChoice"], true);
    assert_eq!(
        ctrl.snapshot()["detected"],
        false,
        "a suspended scan is not a fresh detection"
    );
}

#[tokio::test]
async fn completion_is_visible_and_continuation_preserves_route_progress() {
    let (dir, mut ctrl, settings) = setup("auto").await;
    ctrl.set_available(true, None);
    assert_eq!(ctrl.snapshot()["nextRoute"], Value::Null);
    assert_eq!(ctrl.snapshot()["previousRoute"], Value::Null);
    ctrl.command("jump", Some(&json!(4)), &settings).await;
    assert_eq!(ctrl.snapshot()["complete"], true);
    assert_eq!(ctrl.snapshot()["visible"], true);
    assert_eq!(ctrl.snapshot()["nextRoute"]["id"], "two");
    let (state, route) = ctrl.command("next", None, &settings).await;
    assert_eq!(route.as_deref(), Some("two"));
    assert_eq!(state["index"], 0);
    assert_eq!(state["previousRoute"]["id"], "one");
    assert_eq!(state["previousRoute"]["title"], "Route One");
    assert_eq!(
        state["reviewed"], false,
        "missing review metadata must not claim an upstream review"
    );
    let mut reopened = VnGuideController::new(crate::test_http_client(), dir.path());
    assert_eq!(reopened.configure(&settings, false).await["complete"], true);
}

#[tokio::test]
async fn back_at_start_of_route_returns_to_previous_route_and_preserves_progress() {
    let (_dir, mut ctrl, settings) = setup("auto").await;
    ctrl.set_available(true, None);

    // Complete Route One and continue to Route Two.
    ctrl.command("jump", Some(&json!(4)), &settings).await;
    let (state, route) = ctrl.command("next", None, &settings).await;
    assert_eq!(route.as_deref(), Some("two"));
    assert_eq!(state["routeId"], "two");
    assert_eq!(state["startIndex"], 0);
    assert_eq!(state["previousRoute"]["id"], "one");

    // Advancing inside Route Two hides previousRoute until we return to step 0.
    let (mid, route) = ctrl.command("next", None, &settings).await;
    assert_eq!(route, None);
    assert_eq!(mid["index"], 2);
    assert_eq!(mid["previousRoute"], Value::Null);

    let (start_two, route) = ctrl.command("back", None, &settings).await;
    assert_eq!(route, None);
    assert_eq!(start_two["routeId"], "two");
    assert_eq!(start_two["index"], 0);
    assert_eq!(start_two["previousRoute"]["id"], "one");

    // Back at step 0 of Route Two switches back to Route One at its saved completed state.
    let (back_one, route) = ctrl.command("back", None, &settings).await;
    assert_eq!(route.as_deref(), Some("one"));
    assert_eq!(back_one["routeId"], "one");
    assert_eq!(back_one["complete"], true);
    assert_eq!(back_one["index"], 4);
    assert_eq!(back_one["visible"], true);
    assert_eq!(back_one["nextRoute"]["id"], "two");
    assert_eq!(back_one["previousRoute"], Value::Null);

    // Another Back steps into the final step of Route One.
    let (last_step, route) = ctrl.command("back", None, &settings).await;
    assert_eq!(route, None);
    assert_eq!(last_step["routeId"], "one");
    assert_eq!(last_step["complete"], false);
    assert_eq!(last_step["index"], 3);
    assert_eq!(last_step["text"], "セーブ1にロード");
}

#[tokio::test]
async fn back_to_previous_route_handles_leading_saves_hotkey_mode_mid_progress_and_errors() {
    let (dir, mut ctrl, mut settings) = setup("hotkey").await;
    let game = dir.path().join("game");
    fs::write(
        game.join("route_two.json"),
        json!([{"simpleJp":"セーブ1"},{"simpleJp":"進む"}]).to_string(),
    )
    .unwrap();
    ctrl.set_available(true, None);

    // Leave Route One partway through (index 2).
    ctrl.command("jump", Some(&json!(2)), &settings).await;
    assert_eq!(ctrl.snapshot()["index"], 2);

    // Switch directly to Route Two, which starts with a bundled save step (index=1, startIndex=0).
    settings.insert("vnGuideRoute".into(), json!("two"));
    let route_two = ctrl.configure(&settings, false).await;
    assert_eq!(route_two["routeId"], "two");
    assert_eq!(route_two["index"], 1);
    assert_eq!(route_two["startIndex"], 0);
    assert_eq!(route_two["previousRoute"]["id"], "one");

    // A pending catch-up takes priority over switching routes until undone.
    ctrl.tracker.as_mut().unwrap().recovered_from = Some(0);
    assert_eq!(ctrl.snapshot()["previousRoute"], Value::Null);
    ctrl.tracker.as_mut().unwrap().recovered_from = None;
    assert_eq!(ctrl.snapshot()["previousRoute"]["id"], "one");

    // Start an in-flight update check on Route Two, then go back to Route One.
    let stale_check = ctrl.begin_update_check(true).unwrap();
    let (back_one, route) = ctrl.command("back", None, &settings).await;
    assert_eq!(route.as_deref(), Some("one"));
    assert_eq!(back_one["routeId"], "one");
    assert_eq!(back_one["index"], 2, "must preserve Route One's saved progress");
    assert_eq!(
        back_one["visible"], true,
        "Back to previous route must reveal the HUD even in hotkey mode"
    );
    assert!(!ctrl.finish_update_check(stale_check.run().await));
    assert_eq!(ctrl.snapshot()["routeId"], "one");

    // If the previous route cannot be loaded, stay on the current route and report the error.
    let mut fresh = VnGuideController::new(crate::test_http_client(), dir.path());
    fresh.set_available(true, None);
    let mut only_two_settings = settings.clone();
    only_two_settings.insert("vnGuideRoute".into(), json!("two"));
    let loaded_two = fresh.configure(&only_two_settings, false).await;
    assert_eq!(loaded_two["routeId"], "two");
    assert_eq!(loaded_two["previousRoute"]["id"], "one");
    fs::remove_file(game.join("route_one.json")).unwrap();
    fresh.store.cache.clear();
    let (failed, route) = fresh.command("back", None, &only_two_settings).await;
    assert_eq!(route, None);
    assert_eq!(failed["routeId"], "two");
    assert!(!failed["error"].as_str().unwrap().is_empty());
}

#[tokio::test]
async fn invalid_jump_preserves_position_and_a_valid_jump_clears_the_error() {
    let (_dir, mut ctrl, settings) = setup("auto").await;
    ctrl.command("jump", Some(&json!(2)), &settings).await;
    for value in [json!(-1), json!(1.5), json!(99), Value::Null] {
        let (state, _) = ctrl.command("jump", Some(&value), &settings).await;
        assert_eq!(state["index"], 2);
        assert!(!state["error"].as_str().unwrap().is_empty());
    }
    let (state, _) = ctrl.command("jump", Some(&json!(0)), &settings).await;
    assert_eq!(state["error"], "");
    assert_eq!(state["index"], 0);
}

#[tokio::test]
async fn failed_progress_write_is_visible_and_retryable() {
    let (dir, mut ctrl, settings) = setup("auto").await;
    ctrl.store.progress_file = dir.path().join("directory-instead-of-file");
    fs::create_dir(&ctrl.store.progress_file).unwrap();
    let (state, _) = ctrl.command("next", None, &settings).await;
    assert!(state["error"]
        .as_str()
        .unwrap()
        .contains("save guide progress"));
    ctrl.store.progress_file = dir.path().join("vn-guide-progress.json");
    let (state, _) = ctrl.command("back", None, &settings).await;
    assert_eq!(state["error"], "");
    assert_eq!(state["index"], 0);
}

#[tokio::test]
async fn always_mode_replaces_confirmation_on_the_availability_tick() {
    let (_dir, mut ctrl, _settings) = setup("always").await;
    ctrl.set_available(true, None);
    detect(&mut ctrl);
    advance_choice(&mut ctrl);
    ctrl.logged_until = now_ms() - 1;
    assert!(ctrl.set_available(true, None));
    assert_eq!(ctrl.snapshot()["loggedChoice"], Value::Null);
    assert_eq!(ctrl.snapshot()["visible"], true);
    assert_eq!(ctrl.snapshot()["text"], "進む");
    assert_eq!(ctrl.snapshot()["saveNotice"], false);
}

#[tokio::test]
async fn update_checks_do_not_replace_progress_and_ignore_stale_routes() {
    let (dir, mut ctrl, settings) = setup("auto").await;
    assert!(ctrl.needs_periodic_update_check());
    let check = ctrl.begin_update_check(true).unwrap();
    assert!(ctrl.snapshot()["checkingUpdates"].as_bool().unwrap());
    assert!(!ctrl.needs_periodic_update_check());
    assert!(
        ctrl.begin_update_check(true).is_none(),
        "only one check per selection"
    );
    // Continue reading while the source request is in flight.
    ctrl.command("next", None, &settings).await;
    fs::write(
        dir.path().join("game/route_one.json"),
        json!([{"simpleJp":"変更された選択肢"}]).to_string(),
    )
    .unwrap();
    assert!(ctrl.finish_update_check(check.run().await));
    assert_eq!(ctrl.snapshot()["index"], 2);
    assert_eq!(ctrl.snapshot()["text"], "進む");
    assert_eq!(ctrl.snapshot()["updateAvailable"], true);
    assert_eq!(ctrl.snapshot()["checkingUpdates"], false);
    assert!(!ctrl.needs_periodic_update_check());

    let mut disabled = settings.clone();
    disabled.insert("vnGuideEnabled".into(), json!(false));
    ctrl.configure(&disabled, false).await;
    ctrl.configure(&settings, false).await;
    let reopened_check = ctrl.begin_update_check(false).unwrap();
    assert!(ctrl.finish_update_check(reopened_check.run().await));
    assert_eq!(
        ctrl.snapshot()["updateAvailable"],
        true,
        "reopening cached content must not forget an update"
    );

    let stale = ctrl.begin_update_check(true).unwrap();
    let mut next_route = settings.clone();
    next_route.insert("vnGuideRoute".into(), json!("two"));
    ctrl.configure(&next_route, false).await;
    assert!(!ctrl.finish_update_check(stale.run().await));
    assert_eq!(ctrl.snapshot()["updateAvailable"], false);
    assert_eq!(ctrl.snapshot()["routeId"], "two");
    assert!(
        ctrl.needs_periodic_update_check(),
        "each route gets its own initial check"
    );
}

#[tokio::test]
async fn unavailable_update_source_preserves_the_playable_cached_guide() {
    let (dir, mut ctrl, settings) = setup("auto").await;
    let check = ctrl.begin_update_check(true).unwrap();
    fs::remove_file(dir.path().join("game/route_one.json")).unwrap();
    assert!(ctrl.finish_update_check(check.run().await));
    assert!(!ctrl.snapshot()["updateError"].as_str().unwrap().is_empty());
    assert_eq!(ctrl.snapshot()["error"], "");
    assert_eq!(ctrl.snapshot()["checkingUpdates"], false);
    let (state, _) = ctrl.command("next", None, &settings).await;
    assert_eq!(state["index"], 2);
    assert_eq!(state["text"], "進む");
}

#[tokio::test]
async fn follow_window_and_scale_with_window_default_on_and_scale_hud_layout() {
    let (_dir, mut ctrl, mut settings) = setup("always").await;
    let snap = ctrl.snapshot();
    assert_eq!(snap["followWindow"], true);
    assert_eq!(snap["scaleWithWindow"], true);
    assert_eq!(snap["anchor"], "top-left");

    // 2560x1440 (and larger) keeps max 1.0 scale and full original dimensions.
    let qhd = compute_vn_guide_hud_layout(0, 0, 2560, 1440, &snap);
    assert_eq!(qhd.scale, 1.0);
    assert_eq!((qhd.x, qhd.y, qhd.width, qhd.height), (18, 18, 400, 246));

    // 1920x1080 scales cleanly to 0.75x.
    let fhd = compute_vn_guide_hud_layout(0, 0, 1920, 1080, &snap);
    assert_eq!(fhd.scale, 0.75);
    assert_eq!((fhd.x, fhd.y, fhd.width, fhd.height), (14, 14, 300, 185));

    // 1280x720 and 800x600 clamp at the readable 0.55x floor.
    let hd = compute_vn_guide_hud_layout(100, 50, 1280, 720, &snap);
    assert_eq!(hd.scale, 0.55);
    assert_eq!((hd.x, hd.y, hd.width, hd.height), (110, 60, 220, 146));

    let small = compute_vn_guide_hud_layout(200, 100, 800, 600, &snap);
    assert_eq!(small.scale, 0.55);
    assert_eq!((small.x, small.y, small.width, small.height), (210, 110, 220, 146));

    // Corner presets and normalized custom anchors position cleanly inside the target area.
    let mut tr = snap.clone();
    tr["anchor"] = json!("top-right");
    let tr_layout = compute_vn_guide_hud_layout(100, 50, 1920, 1080, &tr);
    assert_eq!((tr_layout.x, tr_layout.y), (1706, 64));

    let mut bl = snap.clone();
    bl["anchor"] = json!("bottom-left");
    let bl_layout = compute_vn_guide_hud_layout(100, 50, 1920, 1080, &bl);
    assert_eq!((bl_layout.x, bl_layout.y), (114, 931));

    let mut br = snap.clone();
    br["anchor"] = json!("bottom-right");
    let br_layout = compute_vn_guide_hud_layout(100, 50, 1920, 1080, &br);
    assert_eq!((br_layout.x, br_layout.y), (1706, 931));

    let mut custom = snap.clone();
    custom["anchor"] = json!("custom");
    custom["customX"] = json!(0.5);
    custom["customY"] = json!(0.5);
    let custom_layout = compute_vn_guide_hud_layout(100, 50, 1920, 1080, &custom);
    assert_eq!((custom_layout.x, custom_layout.y), (910, 498));

    // Converting dragged coordinates back to normalized ratios round-trips cleanly.
    let (rx, ry) = normalize_vn_guide_custom_anchor(
        100.0,
        50.0,
        1920.0,
        1080.0,
        custom_layout.width as f64,
        custom_layout.height as f64,
        14.0,
        custom_layout.x as f64,
        custom_layout.y as f64,
    );
    assert!((rx - 0.5).abs() < 0.002, "expected rx near 0.5, got {rx}");
    assert!((ry - 0.5).abs() < 0.002, "expected ry near 0.5, got {ry}");

    // Turning off scaling restores full 1.0x dimensions even on a small window.
    settings.insert("vnGuideFollowWindow".into(), json!(false));
    settings.insert("vnGuideScaleWithWindow".into(), json!(false));
    settings.insert("vnGuideAnchor".into(), json!("bottom-right"));
    let updated = ctrl.configure(&settings, false).await;
    assert_eq!(updated["followWindow"], false);
    assert_eq!(updated["scaleWithWindow"], false);
    assert_eq!(updated["anchor"], "bottom-right");
    let unscaled = compute_vn_guide_hud_layout(200, 100, 800, 600, &updated);
    assert_eq!(unscaled.scale, 1.0);
    assert_eq!((unscaled.x, unscaled.y, unscaled.width, unscaled.height), (582, 436, 400, 246));
}

#[tokio::test]
async fn plain_text_hover_controls_defaults_off_and_reserves_chain_room() {
    let (_dir, mut ctrl, mut settings) = setup("always").await;
    let initial = ctrl.snapshot();
    assert_eq!(initial["hoverControls"], false);

    settings.insert("vnGuideDisplayStyle".into(), json!("text"));
    let plain_off = ctrl.configure(&settings, false).await;
    assert_eq!(plain_off["displayStyle"], "text");
    assert_eq!(plain_off["hoverControls"], false);

    settings.insert("vnGuideHoverControls".into(), json!(true));
    let plain_on = ctrl.configure(&settings, false).await;
    assert_eq!(plain_on["displayStyle"], "text");
    assert_eq!(plain_on["hoverControls"], true);

    let mut chain_off = plain_off.clone();
    chain_off["chainEndIndex"] = json!(1);
    chain_off["text"] = json!("調べる");
    let mut chain_on = plain_on.clone();
    chain_on["chainEndIndex"] = json!(1);
    chain_on["text"] = json!("調べる");
    let layout_off = compute_vn_guide_hud_layout(0, 0, 1920, 1080, &chain_off);
    let layout_on = compute_vn_guide_hud_layout(0, 0, 1920, 1080, &chain_on);
    assert!(
        layout_on.height > layout_off.height,
        "hover controls should reserve vertical room for compact controls in plain-text chains ({} vs {})",
        layout_on.height,
        layout_off.height
    );
}
