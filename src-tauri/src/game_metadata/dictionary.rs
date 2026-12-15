use gsm_history::History;
use std::sync::{Arc, LazyLock, Mutex};
use tauri::{AppHandle, Manager};
use tokio::sync::Semaphore;

static ENABLED: LazyLock<bool> = LazyLock::new(|| {
    !std::env::var("GSM_ENABLE_SUDACHI_USER_DICT").is_ok_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        )
    })
});
static WRITER: Semaphore = Semaphore::const_new(1);
static ACTIVE_SCENE: LazyLock<Mutex<String>> = LazyLock::new(|| Mutex::new(String::new()));

pub(crate) enum Selection<'a> {
    Game {
        id: &'a str,
        generation: u64,
        explicit_link: bool,
    },
    Scene(&'a str),
}

fn spawn_sync(
    app: &AppHandle,
    generation: u64,
    scene: Option<String>,
    game_id: Option<(String, bool)>,
) {
    let history = app.state::<Arc<History>>().inner().clone();
    let path = app
        .state::<crate::settings::Settings>()
        .paths
        .active
        .join("gsm.db");
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(_permit) = WRITER.acquire().await else {
            return;
        };
        let result = tokio::task::spawn_blocking(move || -> gsm_history::Result<()> {
            if !path.is_file() || history.generation()? != generation {
                return Ok(());
            }
            let target_id = if let Some(scene_name) = scene {
                if scene_name.is_empty() {
                    None
                } else {
                    history.dictionary_game_for_scene(&path, &scene_name)?
                }
            } else if let Some((id, explicit_link)) = game_id {
                if !explicit_link {
                    let current_scene = ACTIVE_SCENE
                        .lock()
                        .map(|s| s.clone())
                        .unwrap_or_default();
                    if !current_scene.is_empty()
                        && history
                            .dictionary_game_for_scene(&path, &current_scene)?
                            .as_deref()
                            != Some(id.as_str())
                    {
                        return Ok(());
                    }
                }
                Some(id)
            } else {
                None
            };
            history.sync_sudachi_character_names(&path, target_id.as_deref(), generation)?;
            Ok(())
        })
        .await;
        match result {
            Ok(Ok(())) => {}
            Ok(Err(e)) => crate::desktop_log::warn(&app, "sudachi", e.to_string()),
            Err(e) => crate::desktop_log::warn(&app, "sudachi", e.to_string()),
        }
    });
}

pub(crate) fn queue(app: &AppHandle, selection: Selection<'_>) {
    if let Selection::Scene(scene) = &selection {
        app.state::<crate::reader_service::characters::Updates>().scene(scene, false);
    }
    if !*ENABLED {
        return;
    }
    let history = app.state::<Arc<History>>().inner().clone();
    match selection {
        Selection::Game {
            id,
            generation,
            explicit_link,
        } => {
            if id.is_empty() {
                return;
            }
            if explicit_link {
                // Allow the next observed scene line to re-align if the user linked a different game.
                if let Ok(mut active) = ACTIVE_SCENE.lock() {
                    active.clear();
                }
            }
            spawn_sync(app, generation, None, Some((id.to_owned(), explicit_link)));
        }
        Selection::Scene(scene) => {
            let trimmed = scene.trim();
            if let Ok(mut active) = ACTIVE_SCENE.lock() {
                active.clear();
                active.push_str(trimmed);
            }
            let Ok(generation) = history.generation() else {
                return;
            };
            spawn_sync(app, generation, Some(trimmed.to_owned()), None);
        }
    }
}

/// Sync Sudachi's character dictionary when live text intake observes a scene
/// change (covers clipboard/texthooker workflows without OBS).
pub(crate) fn observe_scene(app: &AppHandle, scene: &str) {
    if !*ENABLED {
        return;
    }
    let trimmed = scene.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Ok(mut active) = ACTIVE_SCENE.lock() {
        if *active == trimmed {
            return;
        }
        active.clear();
        active.push_str(trimmed);
    }
    let Ok(generation) = app.state::<Arc<History>>().inner().generation() else {
        return;
    };
    spawn_sync(app, generation, Some(trimmed.to_owned()), None);
}
