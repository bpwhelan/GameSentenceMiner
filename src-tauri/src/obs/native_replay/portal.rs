//! A portal session belongs to a single worker. Its PipeWire node IDs only
//! identify sources in that worker, while restore tokens survive GSM restarts.
use super::{games, text, worker_path, AppHandle, Paths, Worker};
use serde_json::{json, Value};
use std::{collections::BTreeMap, io, path::Path};
use tokio::task::JoinSet;

const TOKEN_FILE: &str = "wayland-shares.json";
type Tokens = BTreeMap<String, String>;

fn tokens(base: &Path) -> Tokens {
    std::fs::read(base.join(TOKEN_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

// Multiple scenes may use different windows from one grant. A successful
// restore spends its token, so rotate all references to it together.
fn save_token(base: &Path, scene: &str, spent: Option<&str>, next: Option<&str>) -> io::Result<()> {
    let mut saved = tokens(base);
    if let Some(spent) = spent {
        saved.retain(|_, token| {
            if token == spent {
                let Some(next) = next else { return false };
                *token = next.to_owned();
            }
            true
        });
    }
    if let Some(next) = next {
        saved.insert(scene.to_owned(), next.to_owned());
    } else if saved.remove(scene).is_none() && spent.is_none() {
        return Ok(());
    }
    // NamedTempFile is owner-only on Unix. Keep grants out of portable
    // scenes, capture.json, renderer IPC, and command-line arguments.
    let mut file = tempfile::NamedTempFile::new_in(base)?;
    serde_json::to_writer(&mut file, &saved)?;
    file.persist(base.join(TOKEN_FILE))?;
    Ok(())
}

fn remember(app: &AppHandle, paths: &Paths, scene: &str, spent: Option<&str>, next: Option<&str>) {
    if let Err(e) = save_token(&paths.base, scene, spent, next) {
        crate::desktop_log::warn(app, "capture", format!("Cannot save Wayland share: {e}"));
    }
}

fn anonymous(target: &Value) -> bool {
    let title = text(&target["match"], "title");
    ["Shared window", "Shared screen"]
        .iter()
        .any(|name| title == *name || title.starts_with(&format!("{name} (")))
}

// The desktop just granted a share for this scene. A single compatible
// choice is authoritative even for old scenes saved as "Shared window".
// Never make this inference from a previous scene's live share.
fn granted_source<'a>(target: &Value, sources: &'a [Value]) -> Option<&'a Value> {
    if !anonymous(target) {
        if let Some(source) = games::resolve(target, sources) {
            return Some(source);
        }
    }
    let mut matches = sources
        .iter()
        .filter(|s| s["kind"] == target["match"]["kind"]);
    let source = matches.next()?;
    matches.next().is_none().then_some(source)
}

struct Response {
    worker: Worker,
    spent: Option<String>,
    token: Value,
    source: Option<Value>,
    scene: String,
}

#[derive(Default)]
pub(super) struct Portal {
    pub system_picker: bool,
    pub editing: bool,
    attempted: bool,
    pending: JoinSet<Result<Response, String>>,
    bindings: BTreeMap<String, String>,
}

impl Portal {
    pub fn requesting(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn switch(&mut self) {
        // Drop the task and its private worker. A late reply cannot be
        // installed on another scene, even if the user switches back.
        self.pending = JoinSet::new();
        self.attempted = false;
    }

    pub fn suppress(&mut self) {
        if self.requesting() {
            self.pending = JoinSet::new();
        }
        self.attempted = true;
    }

    pub fn new_worker(&mut self) {
        self.bindings.clear();
    }

    pub fn resolve<'a>(&self, target: &Value, sources: &'a [Value]) -> Option<&'a Value> {
        if self.system_picker {
            if let Some(id) = self.bindings.get(text(target, "id")) {
                return sources.iter().find(|s| s["id"] == *id);
            }
            if anonymous(target) {
                return None;
            }
        }
        games::resolve(target, sources)
    }

    pub fn should_request(&self, target: &Value) -> bool {
        self.system_picker
            && !self.editing
            && !self.attempted
            && target["match"].is_object()
            && target["needs_selection"] != true
    }

    pub fn request(&mut self, app: &AppHandle, paths: &Paths, target: Value) -> Result<(), String> {
        if self.requesting() || self.editing {
            return Ok(());
        }
        self.attempted = true;
        let spent = tokens(&paths.base).remove(text(&target, "id"));
        let worker = Worker::start(&worker_path(app)?)?;
        // The picker may wait for minutes. Neither the monitor's lock nor
        // the active worker's request queue may wait on that user gesture.
        self.pending.spawn(async move {
            let reply = worker
                .call("permission", json!({"restore_token": spent}))
                .await?;
            let (source, token) = if reply["granted"] == true {
                let catalog = worker.call("sources", Value::Null).await?;
                let sources = catalog["sources"]
                    .as_array()
                    .ok_or("Missing native capture sources")?;
                let source = granted_source(&target, sources).cloned();
                (source, worker.call("portal_token", Value::Null).await?)
            } else {
                (None, Value::Null)
            };
            Ok(Response {
                worker,
                spent,
                token,
                source,
                scene: text(&target, "id").to_owned(),
            })
        });
        Ok(())
    }

    pub fn poll(
        &mut self,
        app: &AppHandle,
        paths: &Paths,
    ) -> Result<Option<(Worker, Value)>, String> {
        let Some(result) = self.pending.try_join_next() else {
            return Ok(None);
        };
        let response = result.map_err(|e| e.to_string())??;
        let token = response.source.as_ref().and(response.token.as_str());
        remember(
            app,
            paths,
            &response.scene,
            response.spent.as_deref(),
            token,
        );
        let Some(source) = response.source else {
            return Ok(None);
        };
        self.new_worker();
        self.bindings
            .insert(response.scene, text(&source, "id").to_owned());
        Ok(Some((response.worker, source)))
    }

    pub async fn bind(
        &mut self,
        app: &AppHandle,
        paths: &Paths,
        scene: &str,
        source: &str,
        worker: &Worker,
    ) {
        self.system_picker = true;
        self.bindings.insert(scene.to_owned(), source.to_owned());
        let token = worker
            .call("portal_token", Value::Null)
            .await
            .unwrap_or_default();
        remember(app, paths, scene, None, token.as_str());
    }

    pub fn forget(&mut self, app: &AppHandle, paths: &Paths, scene: &str) {
        self.bindings.remove(scene);
        remember(app, paths, scene, None, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scene() -> Value {
        json!({"id":"game","match":{"kind":"window","title":"Shared window","priority":"title"}})
    }

    #[test]
    fn single_window_recovers_a_legacy_scene_only_from_its_own_grant() {
        let target = scene();
        let window = json!({"kind":"window","id":"portal:window:42","name":"放課後シンデレラ"});
        let monitor = json!({"kind":"display","id":"portal:display:43","name":"Shared screen"});
        let mut portal = Portal {
            system_picker: true,
            ..Portal::default()
        };
        assert!(granted_source(&target, std::slice::from_ref(&monitor)).is_none());
        let sources = [monitor, window];
        assert_eq!(granted_source(&target, &sources), Some(&sources[1]));
        assert_eq!(portal.resolve(&target, &sources), None);
        portal
            .bindings
            .insert("game".into(), "portal:window:42".into());
        assert_eq!(portal.resolve(&target, &sources), Some(&sources[1]));
        portal.new_worker();
        assert_eq!(portal.resolve(&target, &sources), None);
    }

    #[test]
    fn multiple_windows_require_an_unambiguous_match() {
        let sources = [
            json!({"kind":"window","name":"Shared window"}),
            json!({"kind":"window","name":"Game"}),
        ];
        let mut target = scene();
        assert!(granted_source(&target, &sources).is_none());
        target["match"]["title"] = json!("Game");
        assert_eq!(granted_source(&target, &sources), Some(&sources[1]));
    }

    #[test]
    fn request_only_on_load_and_never_for_an_empty_scene_or_active_editor() {
        let mut portal = Portal::default();
        assert!(!portal.should_request(&scene()));
        portal.system_picker = true;
        assert!(!portal.should_request(&json!({"id":"empty","match":null,"needs_selection":true})));
        assert!(portal.should_request(&scene()));
        portal.suppress();
        assert!(!portal.should_request(&scene()));
        portal.switch();
        assert!(portal.should_request(&scene()));
        portal.editing = true;
        assert!(!portal.should_request(&scene()));
    }

    #[tokio::test]
    async fn switching_scene_discards_an_unanswered_picker() {
        let mut portal = Portal::default();
        portal.pending.spawn(std::future::pending());
        assert!(portal.requesting());
        portal.switch();
        assert!(!portal.requesting());
    }

    #[test]
    fn grants_survive_restart_rotate_together_and_stay_private() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        save_token(base, "a", None, Some("first")).unwrap();
        save_token(base, "b", None, Some("first")).unwrap();
        save_token(base, "c", None, Some("unrelated")).unwrap();
        save_token(base, "a", Some("first"), Some("renewed")).unwrap();
        let saved = tokens(base);
        assert_eq!(saved["a"], "renewed");
        assert_eq!(saved["b"], "renewed");
        assert_eq!(saved["c"], "unrelated");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                base.join(TOKEN_FILE)
                    .metadata()
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        save_token(base, "a", None, None).unwrap();
        assert!(!tokens(base).contains_key("a"));
        assert_eq!(tokens(base)["b"], "renewed");
        save_token(base, "b", Some("renewed"), None).unwrap();
        assert!(!tokens(base).contains_key("b"));
    }
}
