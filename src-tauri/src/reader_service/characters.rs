//! One serial worker for the selected reader. Changes during an import remain pending.
use super::prepare_reader;
use serde_json::json;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::{sync::watch, time::Instant};

const IDLE: Duration = Duration::from_secs(180);

#[derive(Clone)]
struct Request {
    generation: u64,
    scene: String,
    linked: Option<String>,
    last_dialogue: Instant,
}

pub(crate) struct Updates(watch::Sender<Request>);

impl Default for Updates {
    fn default() -> Self {
        Self(
            watch::channel(Request {
                generation: 1,
                scene: String::new(),
                linked: None,
                last_dialogue: Instant::now(),
            })
            .0,
        )
    }
}

impl Updates {
    pub(crate) fn changed(&self, linked: Option<&str>) {
        self.0.send_modify(|request| {
            request.generation += 1;
            if let Some(id) = linked {
                request.linked = Some(id.to_owned());
            }
        });
    }

    pub(crate) fn scene(&self, scene: &str, dialogue: bool) {
        self.0.send_if_modified(|request| {
            let changed = !scene.is_empty() && scene != request.scene;
            if changed {
                request.scene = scene.to_owned();
                request.linked = None;
                request.generation += 1;
            }
            if dialogue {
                request.last_dialogue = Instant::now();
            }
            changed || dialogue
        });
    }
}

fn ready_at(reader: &str, request: &Request, retry: Instant) -> Instant {
    if reader == "yomitan" {
        retry.max(request.last_dialogue + IDLE)
    } else {
        retry
    }
}

pub(crate) fn start(app: &AppHandle) {
    let mut requests = app.state::<Updates>().0.subscribe();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let directory = crate::dictionary_host::overlay_data_path(&app);
        let mut applied = 0;
        let mut generation = 0;
        let mut reader = "yomitan";
        let mut retry = Instant::now();
        let mut backoff = Duration::from_secs(5);
        loop {
            let request = requests.borrow_and_update().clone();
            if generation != request.generation {
                reader = crate::dictionary_host::reader_selection(&app, &directory);
                generation = request.generation;
                retry = Instant::now();
                backoff = Duration::from_secs(5);
            }
            if applied == generation {
                if requests.changed().await.is_err() {
                    return;
                }
                continue;
            }
            tokio::select! {
                biased;
                changed = requests.changed() => { if changed.is_err() { return; } continue; }
                _ = tokio::time::sleep_until(ready_at(reader, &request, retry)) => {}
            }
            match ensure(&app, &requests, generation, reader).await {
                Ok(true) => applied = generation,
                Ok(false) => continue,
                Err(error) => {
                    crate::desktop_log::warn(
                        &app,
                        "dictionary",
                        format!("Character dictionary sync ({reader}): {error}"),
                    );
                    retry = Instant::now() + backoff;
                    backoff = (backoff * 2).min(Duration::from_secs(300));
                }
            }
        }
    });
}

async fn ensure(
    app: &AppHandle,
    requests: &watch::Receiver<Request>,
    generation: u64,
    expected: &str,
) -> Result<bool, String> {
    let (reader, _, page, _lease) = prepare_reader(app).await?;
    let request = requests.borrow().clone();
    if reader != expected {
        return Err("Reader selection changed".into());
    }
    if request.generation != generation
        || (reader == "yomitan" && request.last_dialogue.elapsed() < IDLE)
    {
        return Ok(false);
    }
    let active = crate::desktop_services::paths_for(app).active;
    let port = gsm_settings::gsm_config::get_configured_single_port(&active.join("config.json"));
    let query = {
        let mut params = url::form_urlencoded::Serializer::new(String::new());
        params.append_pair("managed", "true");
        if !request.scene.is_empty() {
            params.append_pair("scene", &request.scene);
        }
        if let Some(id) = &request.linked {
            params.append_pair("linked", id);
        }
        params.finish()
    };
    let urls = json!({
        "indexUrl":format!("http://127.0.0.1:{port}/api/yomitan-index?{query}"),
        "downloadUrl":format!("http://127.0.0.1:{port}/api/yomitan-dict?{query}")
    });
    let script = if reader == "hachidori" {
        format!("(async () => (await import('./gsm/character-dictionary.js')).ensureCharacterDictionary({urls}))()")
    } else {
        format!(
            r#"(async () => {{
            const {{API}} = await import('./js/comm/api.js');
            const {{WebExtension}} = await import('./js/extension/web-extension.js');
            const api = new API(new WebExtension());
            return (await api.gsmYomitanApiInvoke('ensureGsmCharacterDictionary', {urls})).data;
        }})()"#
        )
    };
    let result = crate::dictionary_host::evaluate_raw(app, &page, &script).await?;
    if matches!(
        result["action"].as_str(),
        Some("unchanged" | "updated" | "imported")
    ) || result["reason"] == "removed"
    {
        Ok(true)
    } else {
        Err(format!(
            "Reader did not finish the character dictionary update: {result}"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dialogue_postpones_only_yomitan_and_new_work_survives_an_import() {
        let updates = Updates::default();
        updates.changed(Some("linked-game"));
        let first = updates.0.borrow().clone();
        let now = Instant::now();
        assert_eq!(ready_at("hachidori", &first, now), now);
        assert_eq!(ready_at("owotan", &first, now), now);
        updates.scene("new scene", true);
        let next = updates.0.borrow().clone();
        assert!(next.generation > first.generation);
        assert!(next.linked.is_none());
        assert_eq!(ready_at("yomitan", &next, now), next.last_dialogue + IDLE);
        updates.scene("new scene", true);
        assert_eq!(updates.0.borrow().generation, next.generation);
    }
}
