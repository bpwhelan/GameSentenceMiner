use super::*;
use crate::gui_dialog::{self, Dialog};

async fn wait(app: &AppHandle, label: &str, script: &str) -> Result<(), String> {
    tokio::time::timeout(Duration::from_secs(25), async {
        loop {
            if let Some(window) = app.get_webview_window(label) {
                if app
                    .state::<DesktopState>()
                    .evaluate(&window, script)
                    .await?
                    == true
                {
                    return Ok(());
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| format!("{label} did not complete the review action"))?
}

pub(super) async fn run(app: &AppHandle) -> Result<Value, String> {
    let started = Instant::now();
    let app_handle = app.clone();
    let audio = app
        .state::<crate::settings::Settings>()
        .paths
        .active
        .join("review-fixture.wav");
    let dialog: Dialog =
        serde_json::from_value(json!({"dialog":"ankiConfirmation","expression":"読む",
        "sentence":"本を読む","translation":"Read a book","audio_path":audio}))
        .map_err(|e| e.to_string())?;
    let answer =
        tauri::async_runtime::spawn(async move { gui_dialog::open(&app_handle, dialog).await });
    wait(app,"gsm-anki-confirmation",r#"
        const input = document.querySelector('textarea');
        const action = document.querySelector('.cr-actions button:not(.cr-primary)');
        if (!input || !action || !document.querySelector('.cr-wave-graph path')?.getAttribute('d')) return false;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '小説を読む');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        setTimeout(() => action.click(), 0);
        return true;
    "#).await?;
    let result = tokio::time::timeout(Duration::from_secs(10), answer)
        .await
        .map_err(|_| "No confirmation answer")?
        .map_err(|e| e.to_string())??;
    if result[0] != false || result[1] != "小説を読む" {
        return Err(format!("Unexpected confirmation answer: {result}"));
    }
    let confirmation_ms = started.elapsed().as_secs_f64() * 1000.;
    let started = Instant::now();
    gui_dialog::open(app, Dialog::SessionReview).await?;
    wait(app,"gsm-session-review",r#"
        const input = document.querySelector('textarea');
        const action = document.querySelector('.cr-actions .cr-primary');
        if (!input || !action) return false;
        if (!document.querySelector('.cr-queue button')?.textContent.includes('読む')) throw Error('Saved card missing');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '小説を読む');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        setTimeout(() => action.click(), 0);
        return true;
    "#).await?;
    let render_ms = started.elapsed().as_secs_f64() * 1000.;
    if tokio::time::timeout(Duration::from_secs(15), async {
        while app.get_webview_window("gsm-session-review").is_some() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .is_err()
    {
        let error = if let Some(window) = app.get_webview_window("gsm-session-review") {
            app.state::<DesktopState>().evaluate(&window,
                "return document.querySelector('[role=alert]')?.textContent ?? document.querySelector('.cr-status')?.textContent ?? '';"
            ).await.unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        return Err(format!("Session review did not save and close: {error}"));
    }
    Ok(json!({"confirmation_ms":confirmation_ms,"review_render_ms":render_ms}))
}

pub(super) async fn mining(app: &AppHandle, suite: &str) -> Result<Value, String> {
    let phone = suite.starts_with("phone-review");
    let silent_phone = suite == "phone-review-silence";
    let text_only = suite == "phone-review-text";
    let phase = std::env::var("GSM_SMOKE_PHASE").unwrap_or_default();
    let reopen = !phone && phase == "reopen";
    let service = app.state::<std::sync::Arc<crate::mining::MiningService>>();
    let started = Instant::now();
    let job = if reopen {
        gui_dialog::open(app, Dialog::SessionReview).await?;
        None
    } else if phone {
        let root = app
            .state::<crate::settings::Settings>()
            .paths
            .active
            .clone();
        let mut selected: gsm_mining::text::GameLine = serde_json::from_value(json!({"id":"phone-fixture",
            "text":"本を読む","scene":"EVE R","source":"mobile","session_id":"phone-session","time_epoch":1700000000.0})).map_err(|e|e.to_string())?;
        let mut previous = selected.clone();
        previous.id = "older".into();
        previous.text = "さっき".into();
        previous.time_epoch -= 120.;
        let mut next = selected.clone();
        next.id = "later".into();
        next.text = "そして".into();
        next.time_epoch += 2.;
        selected.prev_id = Some(previous.id.clone());
        selected.next_id = Some(next.id.clone());
        let capture = crate::mining::pipeline::PhoneCapture {
            config: service.load_config()?,
            anki_profile: "Fixture".into(),
            lines: vec![previous, selected.clone(), next],
            selected,
            replay: (!text_only).then(|| root.join("output/Clips/day/line/replay.mp4")),
            audio_window: (!text_only).then_some([1700000000., 1700000004.]),
            has_image: !text_only,
            end_epoch: 1700000004.,
        };
        let service = service.inner().clone();
        let handle = app.clone();
        Some(tauri::async_runtime::spawn(async move {
            crate::mining::pipeline::process_phone_card(&handle, &service, 101, capture).await
        }))
    } else {
        crate::mining::pipeline::spawn_card_processing(
            app.clone(),
            service.inner().clone(),
            101,
            None,
        );
        None
    };
    let label = "gsm-session-review";
    wait(
        app,
        label,
        "return !!document.querySelector('.cr-editor textarea')",
    )
    .await?;
    let editor_ms = started.elapsed().as_millis();
    if !phone && !reopen {
        // Deliver a different word while the fixture still holds the first Anki write.
        crate::mining::pipeline::spawn_card_processing(
            app.clone(),
            service.inner().clone(),
            102,
            None,
        );
    }
    std::fs::write(
        app.state::<crate::settings::Settings>()
            .paths
            .active
            .join("review-ready"),
        [],
    )
    .map_err(|e| e.to_string())?;
    let invoke = |channel, data: Value| async move {
        crate::card_dialog::invoke(app, label, channel, &data).await
    };
    let list = invoke("cardDialog.list", json!({})).await?;
    let entries = list["entries"].as_array().ok_or("Missing review queue")?;
    if reopen && entries.len() != 2 {
        return Err(format!("Expected two saved reviews after restart: {list}"));
    }
    let id = &entries.iter().find(|entry| entry["expression"] == "読む")
        .ok_or("Original word missing from the review queue")?["id"];
    let second = if phone {
        None
    } else {
        let id = tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                let queue = invoke("cardDialog.list", json!({})).await?;
                if let Some(entry) = queue["entries"]
                    .as_array()
                    .and_then(|entries| entries.iter().find(|e| e["expression"] == "本"))
                {
                    return Ok::<_, String>(entry["id"].clone());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .map_err(|_| "Second word never reached the review queue")??;
        Some(id)
    };
    if let Some(second) = second.as_ref().filter(|_| phase == "queue") {
        let root = app.state::<crate::settings::Settings>().paths.active.join("session_review");
        for entry in [id, second] {
            let folder = root.join(entry.as_str().ok_or("Missing review ID")?);
            crate::mining::session_review::wait_for_initial_update(&folder).await;
        }
        return Ok(json!({"queued": [id, second]}));
    }
    let form = invoke("cardDialog.form", json!({"entry":id})).await?;
    let duration = form["audio"]["duration"].as_f64().ok_or("Missing audio")?;
    if silent_phone && (form["audio"]["vadRan"] != true || form["audio"]["voice"] != false) {
        return Err("Silence did not reach review as an unvoiced clip".into());
    }
    if silent_phone {
        wait(app, label, r#"
            const image = document.querySelector('.cr-image img');
            return image?.naturalWidth === 320 && image.naturalHeight === 180
                && !!document.querySelector('.cr-wave-graph path')?.getAttribute('d');
        "#).await?;
    }
    if phone
        && (list["entries"][0]["scene"] != "EVE R"
            || (!text_only && form["picture"].as_str().is_none_or(str::is_empty)))
    {
        return Err("Missing phone capture in the review window".into());
    }
    if (!text_only && duration < 1.0) || form["animated"] != !phone {
        return Err("The queued review did not include editable audio and an animation".into());
    }
    let mut edited = form.clone();
    if phone {
        if form["dialogue"]["previous"] != "さっき" || form["dialogue"]["next"] != "そして"
            || form["dialogue"]["visible"] != true || (!text_only && duration > 2.2) {
            return Err(format!("Missing surrounding text or wrong initial audio interval: {form}"));
        }
        for after in [false, true] {
            edited = invoke("cardDialog.dialogue", json!({"entry":id,"dialogue":edited["dialogue"]["id"],
                "audio":edited["audio"]["id"],"next":after,"translation":""})).await?;
        }
        let duration = edited["audio"]["duration"].as_f64().unwrap_or_default();
        if edited["dialogue"]["lines"] != json!(["さっき","本を読む","そして"])
            || (text_only && duration != 0.) || (!text_only && !(3.7..4.2).contains(&duration)) {
            return Err(format!("Unexpected expanded phone selection: {edited}"));
        }
    }
    let result = invoke(
        "cardDialog.save",
        json!({"entry":id, "edit":{
            "sentence":edited["sentence"],"translation":edited["translation"],"voice":!text_only,
            "nsfw":false,"audio":edited["audio"]["id"],"start":0.25,"end":0.75,"cuts":[],
            "picture":0,"previousPicture":0,"dialogue":edited["dialogue"]["id"]
        }}),
    )
    .await?;
    if result != "saved" {
        return Err(format!("Review edit did not save: {result}"));
    }
    if let Some(id) = second {
        let second_form = invoke("cardDialog.form", json!({"entry": id})).await?;
        if second_form["expression"] != "本"
            || second_form["picture"].as_str().is_none_or(str::is_empty)
            || second_form["audio"]["duration"].as_f64() != Some(duration)
            || second_form["animated"] != true
        {
            return Err("Retiring the source review lost the second word’s editable media".into());
        }
    }
    if let Some(job) = job {
        job.await.map_err(|e| e.to_string())??;
    }
    Ok(json!({"editor_ms":editor_ms, "total_ms":started.elapsed().as_millis()}))
}
