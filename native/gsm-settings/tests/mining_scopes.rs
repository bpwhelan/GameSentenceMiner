use gsm_settings::{
    mining_scopes as scopes, paths::Paths, profile_config, read_object, write_atomic,
};
use serde_json::{json, Value};
use tempfile::tempdir;

#[test]
fn renaming_profiles_preserves_active_settings_and_scene_links() {
    let tmp = tempdir().unwrap();
    let file = tmp.path().join("config.json");
    let paths = Paths {
        active: tmp.path().into(),
        shared: tmp.path().into(),
        has_profile: true,
    };
    profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap();
    let act = |request: Value| scopes::apply(&file, &request);
    act(json!({"op":"createProfile","base":"Default","name":"VN"})).unwrap();
    act(json!({"op":"createScene","base":"VN","name":"Game","sceneId":"scene-1","follow":false}))
        .unwrap();
    scopes::update(&file, |doc| scopes::activate(doc, "Game")).unwrap();
    let before = read_object(&file).unwrap();
    for (target, name) in [("Default", "New"), ("VN", "Game"), ("Game", "  ")] {
        assert!(act(json!({"op":"rename","target":target,"name":name})).is_err());
    }
    assert_eq!(read_object(&file).unwrap(), before);
    act(json!({"op":"rename","target":"VN","name":"Books"})).unwrap();
    let snapshot = act(json!({"op":"rename","target":"Game","name":" My Game "})).unwrap();
    assert_eq!(snapshot["active"], "My Game");
    assert_eq!(snapshot["target"], "My Game");
    let doc = read_object(&file).unwrap();
    assert!(doc["configs"].get("VN").is_none());
    assert!(doc["configs"].get("Game").is_none());
    assert_eq!(doc["configs"]["My Game"]["name"], "My Game");
    assert_eq!(doc["configs"]["My Game"]["scenes"], json!(["Game"]));
    assert_eq!(scopes::parent(&doc, "My Game"), Some("Books"));
    assert_eq!(scopes::scene_id(&doc, "My Game"), Some("scene-1"));
    assert_eq!(
        doc["profile_layers"]["scenes"]["My Game"]["overrides"],
        before["profile_layers"]["scenes"]["Game"]["overrides"]
    );
}

#[test]
fn mining_editor_can_edit_float_offsets_that_javascript_serializes_as_integers() {
    let tmp = tempdir().unwrap();
    let paths = Paths {
        active: tmp.path().into(),
        shared: tmp.path().into(),
        has_profile: true,
    };
    let file = tmp.path().join("config.json");
    write_atomic(&file, &json!({"current_profile":"VN","configs":{"Default":{},"VN":{"audio":{"beginning_offset":0.0}}}})).unwrap();
    profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap();
    let edit = |before: Value, value: Value| {
        scopes::apply(
            &file,
            &json!({"op":"edit","view":"mining","target":"VN","changes":[{
                "path":"audio.beginning_offset","before":before,"value":value,"pinned":false
            }]}),
        )
    };

    edit(json!(0), json!(-0.1)).unwrap();
    assert!(edit(json!(0), json!(0.25)).is_err());
    assert_eq!(
        read_object(&file).unwrap()["configs"]["VN"]["audio"]["beginning_offset"],
        -0.1
    );
}

#[test]
fn scene_overrides_and_shared_connections_survive_reopen_and_other_settings_writers() {
    let tmp = tempdir().unwrap();
    let paths = Paths {
        active: tmp.path().into(),
        shared: tmp.path().into(),
        has_profile: true,
    };
    let file = tmp.path().join("config.json");
    let old = json!({"current_profile":"VN","configs":{"Default":{"ai":{"api_key":"old"}},"VN":{"ai":{"api_key":"chosen"},"custom":{"plugin":true},"scenes":["Game"]}}});
    write_atomic(&file, &old).unwrap();
    profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap();
    assert_eq!(
        read_object(&tmp.path().join("config.pre-scopes.json")).unwrap(),
        old
    );
    let act = |a: Value| scopes::apply(&file, &a);
    let edit = |target: Value, path, old: Value, value: Value, pinned| json!({"op":"edit","target":target,"changes":[{"path":path,"before":old,"value":value,"pinned":pinned}]});
    act(json!({"op":"createScene","base":"VN","name":"Game","follow":true})).unwrap();
    act(edit(
        json!(null),
        "ai.api_key",
        json!("chosen"),
        json!("new"),
        false,
    ))
    .unwrap();
    assert!(act(edit(
        json!("Game"),
        "ai.api_key",
        json!("new"),
        json!("bad"),
        false
    ))
    .is_err());
    act(edit(
        json!("Game"),
        "audio.end_offset",
        json!(0.5),
        json!(0.5),
        false,
    ))
    .unwrap();
    act(edit(
        json!("VN"),
        "audio.end_offset",
        json!(0.5),
        json!(1.5),
        false,
    ))
    .unwrap();
    assert!(act(edit(
        json!("VN"),
        "audio.end_offset",
        json!(0.5),
        json!(2.5),
        false
    ))
    .is_err());
    act(edit(
        json!("VN"),
        "audio.beginning_offset",
        json!(-0.5),
        json!(-1.0),
        false,
    ))
    .unwrap();
    let read = || read_object(&file).unwrap();
    assert_eq!(read()["configs"]["Game"]["custom"]["plugin"], true);
    assert_eq!(read()["configs"]["Game"]["audio"]["end_offset"], 0.5);
    assert_eq!(read()["configs"]["Game"]["audio"]["beginning_offset"], -1.0);
    assert_eq!(read()["configs"]["Default"]["ai"]["api_key"], "new");
    act(edit(
        json!(null),
        "anki.api_key",
        json!(""),
        json!("anki-secret"),
        false,
    ))
    .unwrap();
    assert_eq!(read()["configs"]["Default"]["anki"]["api_key"], "anki-secret");
    assert_eq!(read()["configs"]["VN"]["anki"]["api_key"], "anki-secret");
    assert_eq!(read()["configs"]["Game"]["anki"]["api_key"], "anki-secret");
    assert!(act(edit(
        json!("Game"),
        "anki.api_key",
        json!("anki-secret"),
        json!("per-profile-not-allowed"),
        false
    ))
    .is_err());
    act(json!({"op":"edit","target":"Game","changes":[{"path":"audio.end_offset","before":0.5,"pinned":true,"inherit":true}]})).unwrap();
    assert_eq!(read()["configs"]["Game"]["audio"]["end_offset"], 1.5);
    scopes::update(&file, |doc| {
        doc["current_profile"] = json!("Game");
        Ok(())
    })
    .unwrap();
    gsm_settings::gsm_config::save_target_language(&file, "ko").unwrap();
    act(edit(
        json!("VN"),
        "general.target_language",
        json!("ja"),
        json!("fr"),
        false,
    ))
    .unwrap();
    assert_eq!(
        read()["configs"]["Game"]["general"]["target_language"],
        "ko"
    );
    assert!(!profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap());
    assert!(act(json!({"op":"createScene","base":"Game","name":"Nested","follow":true})).is_err());
    assert!(act(json!({"op":"delete","target":"VN"})).is_err());
    act(json!({"op":"createScene","base":"VN","name":"Frozen","follow":false})).unwrap();
    act(edit(
        json!("VN"),
        "audio.end_offset",
        json!(1.5),
        json!(3.0),
        false,
    ))
    .unwrap();
    assert_eq!(read()["configs"]["Frozen"]["audio"]["end_offset"], 1.5);
    assert_eq!(read()["configs"]["Game"]["audio"]["end_offset"], 3.0);
    act(edit(
        json!("Game"),
        "overlay.periodic",
        json!(false),
        json!(true),
        false,
    ))
    .unwrap();
    assert_eq!(read()["overlay"]["periodic"], true);
    let view = scopes::base_profiles(&file).unwrap();
    assert_eq!(view["currentProfile"], "VN");
    assert!(!view["profiles"]
        .as_array()
        .unwrap()
        .contains(&json!("Game")));
    scopes::relate_scene(&file, "Game", "Other", true).unwrap();
    assert_eq!(scopes::parent(&read(), "Game"), Some("Other"));
    assert_eq!(
        read()["configs"]["Game"]["general"]["target_language"],
        "ko"
    );
}

#[test]
fn text_workspace_edits_stay_with_the_original_scene_and_detect_conflicts() {
    let root = tempdir().unwrap();
    let paths = Paths {
        active: root.path().into(),
        shared: root.path().into(),
        has_profile: true,
    };
    let file = root.path().join("config.json");
    profile_config::prepare(&paths, root.path(), "2026.11.0").unwrap();
    scopes::apply(
        &file,
        &json!({"op":"createScene","base":"Default","name":"Game"}),
    )
    .unwrap();
    scopes::update(&file, |doc| scopes::activate(doc, "Game")).unwrap();
    let workspace = gsm_settings::workspace::Workspace::new(root.path());
    let loaded = workspace.named_text().unwrap();
    assert_eq!(loaded["name"], "Game");
    let before = &loaded["config"];
    let mut after = before.clone();
    after["remove_numbers"] = json!(!before["remove_numbers"].as_bool().unwrap());
    scopes::update(&file, |doc| scopes::activate(doc, "Default")).unwrap();
    workspace.save_named_text("Game", before, &after).unwrap();
    assert_eq!(workspace.text().unwrap(), *before);
    let saved = read_object(&file).unwrap();
    assert_eq!(
        saved["profile_layers"]["scenes"]["Game"]["overrides"]["text_processing.remove_numbers"],
        after["remove_numbers"]
    );
    let mut changed = after.clone();
    changed["remove_repeated_chars_config"]["repeat_count"] = json!(2);
    workspace.save_named_text("Game", &after, &changed).unwrap();
    let mut stale = after.clone();
    stale["remove_repeated_chars_config"]["repeat_count"] = json!(3);
    assert!(workspace.save_named_text("Game", &after, &stale).is_err());
}

#[test]
fn standalone_writer_merges_visible_edits_and_preserves_hidden_game_layers() {
    let root = tempdir().unwrap();
    let paths = Paths {
        active: root.path().into(),
        shared: root.path().into(),
        has_profile: true,
    };
    let file = root.path().join("config.json");
    profile_config::prepare(&paths, root.path(), "2026.11.0").unwrap();
    scopes::apply(
        &file,
        &json!({"op":"createScene","base":"Default","name":"Game"}),
    )
    .unwrap();
    let mut visible = read_object(&file).unwrap();
    visible.as_object_mut().unwrap().remove("profile_layers");
    let mut after = visible.clone();
    after["current_profile"] = json!("Game");
    after["configs"]["Game"]["audio"]["enabled"] = json!(false);
    gsm_settings::profile_editor::save_standalone_edits(&file, &visible, &after).unwrap();
    let saved = read_object(&file).unwrap();
    assert_eq!(saved["current_profile"], "Game");
    assert_eq!(
        saved["profile_layers"]["scenes"]["Game"]["overrides"]["audio.enabled"],
        false
    );
    assert_eq!(saved["configs"]["Default"]["audio"]["enabled"], true);
}

#[test]
fn obs_settings_migrate_from_the_active_scene_and_stay_global_after_switching() {
    let tmp = tempdir().unwrap();
    let paths = Paths {
        active: tmp.path().into(),
        shared: tmp.path().into(),
        has_profile: true,
    };
    let file = tmp.path().join("config.json");
    let old = json!({
        "current_profile":"Game",
        "configs":{
            "Default":{"obs":{"recording_fps":15}},
            "Game":{"obs":{"recording_fps":24}, "screenshot":{"animated":true}}
        },
        "profile_layers":{
            "version":1, "global":{"obs.port":7333},
            "scenes":{"Game":{"parent":"Default","overrides":{
                "obs.recording_fps":24, "screenshot.animated":true
            }}}
        }
    });
    write_atomic(&file, &old).unwrap();
    profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap();
    assert_eq!(
        read_object(&tmp.path().join("config.pre-scopes.json")).unwrap(),
        old
    );
    let doc = read_object(&file).unwrap();
    let obs = &doc["configs"]["Game"]["obs"];
    assert_eq!(doc["configs"]["Game"]["native_capture"]["fps"], 24);
    assert_eq!(obs["recording_fps"], 24);
    assert_eq!(obs["port"], 7333);
    assert_eq!(&doc["configs"]["Default"]["obs"], obs);
    assert_eq!(
        doc["profile_layers"]["scenes"]["Game"]["overrides"],
        json!({"screenshot.animated":true})
    );
    let snapshot = scopes::read(&file, &json!({"view":"obs","target":"Default"})).unwrap();
    assert!(snapshot["target"].is_null());
    assert!(snapshot["animatedLockFps"].is_number());
    for key in obs.as_object().unwrap().keys() {
        let path = format!("obs.{key}");
        assert!(snapshot["fields"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == path && f["global"] == true && f["pinned"] == false));
    }
    let edit = json!({"op":"edit","view":"obs","target":null,"changes":[
        {"path":"obs.recording_fps","before":24,"value":12,"pinned":false}
    ]});
    scopes::update(&file, |doc| scopes::activate(doc, "Default")).unwrap();
    scopes::apply(&file, &edit).unwrap();
    assert!(scopes::apply(&file, &edit).is_err());
    let capture = scopes::read(&file, &json!({"view":"capture"})).unwrap();
    assert!(capture["target"].is_null());
    assert!(capture["fields"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "native_capture.fps" && f["value"] == 24 && f["global"] == true));
    let video_edit = |fps| {
        json!({"op":"edit","view":"capture","changes":[
            {"path":"native_capture.fps","before":24,"value":fps,"pinned":false}
        ]})
    };
    assert!(scopes::apply(&file, &video_edit(61)).is_err());
    scopes::apply(&file, &video_edit(60)).unwrap();
    scopes::apply(
        &file,
        &json!({"op":"createScene","base":"Default","name":"Frozen","follow":false}),
    )
    .unwrap();
    let doc = read_object(&file).unwrap();
    for profile in doc["configs"].as_object().unwrap().values() {
        assert_eq!(profile["obs"]["recording_fps"], 12);
        assert_eq!(profile["native_capture"]["fps"], 60);
    }
    assert!(!doc["profile_layers"]["scenes"]["Frozen"]["overrides"]
        .as_object()
        .unwrap()
        .keys()
        .any(|k| k.starts_with("obs.")));
    assert!(!profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap());
}

#[test]
fn key_settings_share_connections_and_keep_game_offsets_in_one_transaction() {
    let tmp = tempdir().unwrap();
    let paths = Paths {
        active: tmp.path().into(),
        shared: tmp.path().into(),
        has_profile: true,
    };
    let file = tmp.path().join("config.json");
    profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap();
    scopes::apply(
        &file,
        &json!({"op":"createScene","base":"Default","name":"Game","follow":true}),
    )
    .unwrap();
    let view = json!({"target":"Game","view":"mining"});
    let snapshot = scopes::read(&file, &view).unwrap();
    let fields = snapshot["fields"].as_array().unwrap();
    let port = fields
        .iter()
        .find(|f| f["path"] == "general.single_port")
        .unwrap();
    assert_eq!(port["global"], true);
    assert!(!fields
        .iter()
        .any(|f| ["obs.", "overlay.", "text_processing."]
            .iter()
            .any(|prefix| f["path"].as_str().unwrap().starts_with(prefix))));
    let offset = fields
        .iter()
        .find(|f| f["path"] == "audio.end_offset")
        .unwrap();
    let mut req = json!({"target":"Game","view":"mining","op":"edit","changes":[
        {"path":"general.single_port","before":port["value"],"value":7891,"pinned":false},
        {"path":"audio.end_offset","before":99,"value":1.25,"pinned":false}
    ]});
    let before = read_object(&file).unwrap();
    assert!(scopes::apply(&file, &req).is_err());
    assert_eq!(read_object(&file).unwrap(), before);
    req["changes"][1]["before"] = offset["value"].clone();
    scopes::apply(&file, &req).unwrap();
    let saved = read_object(&file).unwrap();
    assert_eq!(saved["configs"]["Default"]["general"]["single_port"], 7891);
    assert_eq!(saved["configs"]["Game"]["audio"]["end_offset"], 1.25);
    assert_eq!(
        saved["configs"]["Default"]["audio"]["end_offset"],
        offset["value"]
    );
    let obs = scopes::read(&file, &json!({"view":"obs"})).unwrap();
    assert!(obs["fields"]
        .as_array()
        .unwrap()
        .iter()
        .all(|f| f["path"].as_str().unwrap().starts_with("obs.")));
}

#[test]
fn capture_settings_can_be_tied_to_profiles_with_scene_overrides_and_restored_to_global() {
    let tmp = tempdir().unwrap();
    let paths = Paths {
        active: tmp.path().into(),
        shared: tmp.path().into(),
        has_profile: true,
    };
    let file = tmp.path().join("config.json");
    profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap();
    scopes::apply(
        &file,
        &json!({"op":"createProfile","base":"Default","name":"VN"}),
    )
    .unwrap();
    scopes::apply(
        &file,
        &json!({"op":"createScene","base":"VN","name":"ActionGame","follow":true}),
    )
    .unwrap();

    // Default scope is global, and auto FPS resolves to the stable static floor (5 FPS).
    let initial = scopes::read(&file, &json!({"view":"capture"})).unwrap();
    assert_eq!(initial["captureSettingsScope"], "global");
    assert!(initial["target"].is_null());
    assert_eq!(initial["autoCaptureFps"], 5);
    assert_eq!(initial["autoCaptureReason"], "static");

    // Opt into per-profile capture/OBS settings.
    let switched = scopes::apply(
        &file,
        &json!({"op":"setCaptureScope","view":"capture","scope":"profile"}),
    )
    .unwrap();
    assert_eq!(switched["captureSettingsScope"], "profile");
    assert_eq!(switched["target"], "Default");
    let fields = switched["fields"].as_array().unwrap();
    assert!(fields
        .iter()
        .any(|f| f["path"] == "obs.host" && f["global"] == true));
    assert!(fields
        .iter()
        .any(|f| f["path"] == "obs.recording_fps" && f["global"] == false));
    assert!(fields
        .iter()
        .any(|f| f["path"] == "native_capture.fps" && f["global"] == false));
    assert!(fields
        .iter()
        .any(|f| f["path"] == "native_capture.fps_mode" && f["global"] == false));

    // Customize VN capture settings without affecting Default.
    scopes::apply(
        &file,
        &json!({"op":"edit","view":"capture","target":"VN","changes":[
            {"path":"native_capture.fps_mode","before":"auto","value":"custom","pinned":false},
            {"path":"native_capture.fps","before":15,"value":3,"pinned":false},
            {"path":"obs.fps_mode","before":"auto","value":"custom","pinned":false},
            {"path":"obs.recording_fps","before":15,"value":8,"pinned":false}
        ]}),
    )
    .unwrap();
    let doc = read_object(&file).unwrap();
    assert_eq!(doc["configs"]["Default"]["native_capture"]["fps_mode"], "auto");
    assert_eq!(doc["configs"]["Default"]["native_capture"]["fps"], 15);
    assert_eq!(doc["configs"]["VN"]["native_capture"]["fps_mode"], "custom");
    assert_eq!(doc["configs"]["VN"]["native_capture"]["fps"], 3);
    assert_eq!(doc["configs"]["ActionGame"]["native_capture"]["fps"], 3);

    // Pin an override on the scene profile and enable animated screenshots for it.
    scopes::apply(
        &file,
        &json!({"op":"edit","view":"capture","target":"ActionGame","changes":[
            {"path":"native_capture.fps","before":3,"value":30,"pinned":false}
        ]}),
    )
    .unwrap();
    scopes::apply(
        &file,
        &json!({"op":"edit","view":"mining","target":"ActionGame","changes":[
            {"path":"screenshot.animated","before":false,"value":true,"pinned":false},
            {"path":"screenshot.animated_settings.fps","before":15,"value":20,"pinned":false}
        ]}),
    )
    .unwrap();
    let action_snap = scopes::read(&file, &json!({"view":"capture","target":"ActionGame"})).unwrap();
    assert_eq!(action_snap["autoCaptureFps"], 20);
    assert_eq!(action_snap["autoCaptureReason"], "animated");
    assert_eq!(action_snap["animatedLockFps"], 20);
    assert!(action_snap["fields"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "native_capture.fps" && f["value"] == 30 && f["pinned"] == true && f["baseValue"] == 3));

    // Re-running prepare() must preserve per-profile capture settings and scene overrides.
    assert!(!profile_config::prepare(&paths, tmp.path(), "2026.11.0").unwrap());
    let doc = read_object(&file).unwrap();
    assert_eq!(doc["capture_settings_scope"], "profile");
    assert_eq!(doc["configs"]["VN"]["native_capture"]["fps"], 3);
    assert_eq!(doc["configs"]["ActionGame"]["native_capture"]["fps"], 30);

    // Unpinning returns the scene profile to its base profile value.
    scopes::apply(
        &file,
        &json!({"op":"edit","view":"capture","target":"ActionGame","changes":[
            {"path":"native_capture.fps","before":30,"pinned":true,"inherit":true}
        ]}),
    )
    .unwrap();
    assert_eq!(
        read_object(&file).unwrap()["configs"]["ActionGame"]["native_capture"]["fps"],
        3
    );

    // Switching back to global promotes the targeted profile's capture settings everywhere.
    let back = scopes::apply(
        &file,
        &json!({"op":"setCaptureScope","view":"capture","scope":"global","target":"VN"}),
    )
    .unwrap();
    assert_eq!(back["captureSettingsScope"], "global");
    assert!(back["target"].is_null());
    let doc = read_object(&file).unwrap();
    for profile in doc["configs"].as_object().unwrap().values() {
        assert_eq!(profile["native_capture"]["fps_mode"], "custom");
        assert_eq!(profile["native_capture"]["fps"], 3);
        assert_eq!(profile["obs"]["recording_fps"], 8);
    }
}

#[test]
fn effective_capture_fps_tracks_auto_static_animated_video_and_custom_modes() {
    let static_auto = json!({
        "obs": {"fps_mode": "auto", "recording_fps": 30},
        "native_capture": {"fps_mode": "auto", "fps": 30},
        "screenshot": {"animated": false, "animated_settings": {"fps": 20}},
        "anki": {"video": {"name": "", "enabled": true}}
    });
    assert_eq!(scopes::effective_obs_fps(&static_auto), scopes::AUTO_STATIC_CAPTURE_FPS);
    assert_eq!(scopes::effective_native_capture_fps(&static_auto), scopes::AUTO_STATIC_CAPTURE_FPS);

    let animated_auto = json!({
        "obs": {"fps_mode": "auto", "recording_fps": 10},
        "native_capture": {"fps_mode": "auto", "fps": 10},
        "screenshot": {"animated": true, "animated_settings": {"fps": 24}}
    });
    assert_eq!(scopes::effective_obs_fps(&animated_auto), 24);
    assert_eq!(scopes::effective_native_capture_fps(&animated_auto), 24);

    let video_auto = json!({
        "obs": {"fps_mode": "auto", "recording_fps": 10},
        "native_capture": {"fps_mode": "auto", "fps": 10},
        "screenshot": {"animated": false, "animated_settings": {"fps": 18}},
        "anki": {"video": {"name": "Video", "enabled": true}}
    });
    assert_eq!(scopes::effective_obs_fps(&video_auto), 18);
    assert_eq!(scopes::effective_native_capture_fps(&video_auto), 18);

    let custom_static = json!({
        "obs": {"fps_mode": "custom", "recording_fps": 2},
        "native_capture": {"fps_mode": "custom", "fps": 2},
        "screenshot": {"animated": false, "animated_settings": {"fps": 20}}
    });
    assert_eq!(scopes::effective_obs_fps(&custom_static), 2);
    assert_eq!(scopes::effective_native_capture_fps(&custom_static), 2);

    let custom_animated = json!({
        "obs": {"fps_mode": "custom", "recording_fps": 5},
        "native_capture": {"fps_mode": "custom", "fps": 5},
        "screenshot": {"animated": true, "animated_settings": {"fps": 20}}
    });
    assert_eq!(scopes::effective_obs_fps(&custom_animated), 20);
    assert_eq!(scopes::effective_native_capture_fps(&custom_animated), 20);
}
