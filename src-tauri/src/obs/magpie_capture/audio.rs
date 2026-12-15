use crate::obs::{text, Obs};
use serde_json::{json, Value};

// Window/game capture's embedded WASAPI input goes inactive with its parent.
// GSM scenes already have an independent audio item. Custom scenes may need
// an audio-only replacement while their original video item is hidden.
pub(super) async fn sync(
    obs: &Obs,
    app: &tauri::AppHandle,
    scene: &str,
    video_name: &str,
    game: &Value,
    items: &[Value],
    embedded: Option<&Value>,
) -> Result<(), String> {
    let name = format!("{video_name} Audio");
    let existing = items.iter().find(|i| i["sourceName"] == name);
    let mut needed = embedded;
    if let Some(settings) = embedded {
        for item in items.iter().filter(|i| {
            i["inputKind"] == "wasapi_process_output_capture"
                && i["sceneItemEnabled"] == true
                && i["sourceName"] != name
        }) {
            if obs.input_settings(app, item).await?["window"] == settings["window"] {
                needed = None;
                break;
            }
        }
    }
    let Some(settings) = needed else {
        if let Some(item) = existing {
            obs.call(
                app,
                "RemoveSceneItem",
                json!({"sceneUuid":scene,"sceneItemId":item["sceneItemId"]}),
            )
            .await?;
        }
        return Ok(());
    };
    let input =
        json!({"window":settings["window"],"priority":settings["priority"].as_i64().unwrap_or(0)});
    let id = if let Some(item) = existing {
        let current = obs.input_settings(app, item).await?;
        if current["window"] != input["window"]
            || current["priority"].as_i64().unwrap_or(0) != input["priority"].as_i64().unwrap_or(0)
        {
            obs.call(
                app,
                "SetInputSettings",
                json!({"inputName":name,"inputSettings":input}),
            )
            .await?;
        }
        if item["sceneItemEnabled"] == true {
            return Ok(());
        }
        item["sceneItemId"].clone()
    } else {
        obs.call(app, "CreateInput", json!({"sceneUuid":scene,"inputName":name,
            "inputKind":"wasapi_process_output_capture","inputSettings":input,"sceneItemEnabled":false})).await?["sceneItemId"].clone()
    };
    // Preserve the game input's mixer routing before exposing the audio item.
    let original = json!({"inputName":text(game, "sourceName")});
    for (property, field) in [
        ("Mute", "inputMuted"),
        ("Volume", "inputVolumeMul"),
        ("AudioBalance", "inputAudioBalance"),
        ("AudioSyncOffset", "inputAudioSyncOffset"),
        ("AudioTracks", "inputAudioTracks"),
        ("AudioMonitorType", "monitorType"),
    ] {
        let value = obs
            .call(app, &format!("GetInput{property}"), original.clone())
            .await?;
        obs.call(
            app,
            &format!("SetInput{property}"),
            json!({"inputName":name, (field):value[field]}),
        )
        .await?;
    }
    obs.call(
        app,
        "SetSceneItemEnabled",
        json!({"sceneUuid":scene,"sceneItemId":id,"sceneItemEnabled":true}),
    )
    .await?;
    Ok(())
}
