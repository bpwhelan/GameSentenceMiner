#![cfg_attr(windows, windows_subsystem = "windows")]

use gsm_texthook::Controller;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    error::Error,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn Error>>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profile {
    title: String,
    executable: PathBuf,
    engine: String,
    arch: String,
    #[serde(default)]
    arguments: Vec<String>,
    #[serde(default)]
    ignore_prefixes: Vec<String>,
}

fn read(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

// Only rename a complete, flushed document. Readers can observe the previous snapshot during a rewrite.
fn publish(path: &Path, value: &Value) -> io::Result<()> {
    let pending = path.with_extension("partial");
    let mut file = fs::File::create(&pending)?;
    serde_json::to_writer(&mut file, value)?;
    file.flush()?;
    file.sync_data()?;
    drop(file);
    fs::rename(pending, path)
}

fn cli(root: &Path, engine: &str, arch: &str) -> Result<PathBuf> {
    let relative = match (engine, arch) {
        ("luna", "x86") => "luna_builds/LunaHostCLI32.exe",
        ("luna", "x64") => "luna_builds/LunaHostCLI64.exe",
        ("textractor", "x86") => "textractor_builds/_x86/TextractorCLI.exe",
        ("textractor", "x64") => "textractor_builds/_x64/TextractorCLI.exe",
        _ => return Err("Invalid hook engine or architecture".into()),
    };
    Ok(root.join("engines").join(relative))
}

fn session(root: &Path, key: &str, profile: Profile, game: &mut Child) -> Result<()> {
    let state = root.join("state");
    let journal = root.join("journal");
    fs::create_dir_all(&state)?;
    fs::create_dir_all(&journal)?;
    let status = state.join(format!("{key}.json"));
    let selection = state.join(format!("{key}.choice"));
    let saved = read(&selection).unwrap_or_default();
    let engine = saved["engine"].as_str().unwrap_or(&profile.engine);
    if engine == "ocr" {
        let mut state = json!({"v":1,"game":key,"title":profile.title,"engine":"ocr","running":true,"session":Uuid::new_v4().to_string(),"hooks":[]});
        while game.try_wait()?.is_none() {
            state["heartbeat"] = json!(std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis() as u64);
            publish(&status, &state)?;
            thread::sleep(Duration::from_secs(2));
        }
        state["running"] = json!(false);
        return Ok(publish(&status, &state)?);
    }
    let cli = cli(root, engine, &profile.arch)?;
    let session = Uuid::new_v4().to_string();
    let err = Arc::new(Mutex::new(None::<String>));
    let sink_error = err.clone();
    let game_key = key.to_owned();
    let title = profile.title.clone();
    let captured_session = session.clone();
    let ignored = profile.ignore_prefixes;
    let count = Mutex::new(0u64);
    let control = Controller::new(move |event, line| {
        if event != "texthook.output" {
            return;
        }
        let Some(text) = line["text"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        if ignored
            .iter()
            .any(|prefix| !prefix.is_empty() && text.starts_with(prefix))
        {
            return;
        }
        let mut sequence = count.lock().unwrap();
        let id = Uuid::new_v4().to_string();
        let row = json!({"v":1,"id":id,"game":game_key,"title":title,"session":captured_session,
            "seq":*sequence,"at":line["capturedAt"],"text":text,"source":"texthook"});
        if let Err(e) = publish(&journal.join(format!("{id}.json")), &row) {
            *sink_error.lock().unwrap() = Some(format!("Could not save dialogue: {e}"));
        } else {
            *sequence += 1;
        }
    });
    let mut snapshot = json!({"v":1,"game":key,"title":profile.title,"session":session,"engine":engine,
        "running":true,"hooks":[]});
    publish(&status, &snapshot)?;
    let capture = (|| -> Result<()> {
        control.request(
            "start",
            json!({"pid":game.id(),"engine":engine,"arch":profile.arch,"cliPath":cli,
            "exeName":profile.executable.file_name().and_then(|n| n.to_str()),
            "autoSelectHookFunction": if saved["ambiguous"] != true {saved["function"].as_str()} else {None},
            "adaptiveFlushDelay":true,"flushDelayMs":220}),
        )?;
        let mut previous = Value::Null;
        while game.try_wait()?.is_none() {
            if control.request("status", Value::Null)?["running"] != true {
                return Err("The hook host exited while the game was running".into());
            }
            let hooks = control.request("hooks", Value::Null)?;
            let choices = hooks["hooks"].as_array().cloned().unwrap_or_default();
            let choice = read(&selection).unwrap_or_default();
            if choice["engine"] == engine {
                let candidates: Vec<_> = choices
                    .iter()
                    .filter(|hook| {
                        hook["function"] == choice["function"]
                            && if choice["session"] == session && choice["hookId"].is_string() {
                                hook["id"] == choice["hookId"]
                            } else {
                                choice["ambiguous"] != true
                            }
                    })
                    .collect();
                if let [hook] = candidates.as_slice() {
                    if hooks["selectedHookId"] != hook["id"] {
                        control.request("select", json!({"hookId":hook["id"]}))?;
                    }
                }
            }
            snapshot["hooks"]=json!(choices.iter().take(100).map(|h|json!({"id":h["id"],"function":h["function"],
                "sample":h["preview"].as_str().unwrap_or("").chars().take(140).collect::<String>()})).collect::<Vec<_>>());
            snapshot["selectedHookId"] = hooks["selectedHookId"].clone();
            if let Some(e) = err.lock().unwrap().as_ref() {
                snapshot["error"] = json!(e)
            }
            if snapshot != previous {
                publish(&status, &snapshot)?;
                previous = snapshot.clone()
            }
            thread::sleep(Duration::from_millis(700));
        }
        Ok(())
    })();
    control.shutdown();
    snapshot["running"] = json!(false);
    if let Err(e) = &capture {
        snapshot["error"] = json!(e.to_string());
    }
    publish(&status, &snapshot)?;
    capture
}

fn run(root: &Path) -> Result<()> {
    let key = env::args()
        .nth(1)
        .ok_or("Supply a game profile, for example eve-r")?;
    if key.is_empty()
        || key.len() > 80
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err("Invalid game profile name".into());
    }
    let profile: Profile = serde_json::from_slice(&fs::read(
        root.join("profiles").join(format!("{key}.json")),
    )?)?;
    let executable = &profile.executable;
    if !executable.is_absolute() {
        return Err("Game executable must have an absolute path".into());
    }
    let mut game = Command::new(executable)
        .args(&profile.arguments)
        .current_dir(executable.parent().ok_or("Missing game directory")?)
        .spawn()?;
    let result = session(root, &key, profile, &mut game);
    // A missing hook engine must never end the user's game or its Wine session.
    game.wait()?;
    result
}

fn main() {
    let Ok(exe) = env::current_exe() else { return };
    let root = exe.parent().unwrap();
    if let Err(e) = run(root) {
        let _ = fs::write(root.join("last-error.txt"), e.to_string());
        eprintln!("{e}");
        std::process::exit(1);
    }
}
