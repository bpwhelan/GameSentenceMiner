//! Native persistence for desktop preferences, mining profiles, and game overrides.
pub mod gsm_config;
pub mod mining_scopes;
#[path = "profile_config/editor.rs"]
pub mod profile_editor;
pub mod notifications;
pub mod onboarding;
pub mod paths;
pub mod preferences;
pub mod profiles;
#[cfg(feature = "profile-upgrade")]
pub mod profile_config;
pub mod runtime_state;
pub mod workspace;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::UNIX_EPOCH,
};
pub type Result<T> = std::result::Result<T, String>;

type FileStamp = Option<(u64, u128)>;

fn file_stamp(path: &Path) -> FileStamp {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((meta.len(), modified))
}

fn object_cache() -> &'static Mutex<HashMap<PathBuf, (FileStamp, Arc<Value>)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (FileStamp, Arc<Value>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn invalidate_object_cache(path: &Path) {
    if let Ok(mut guard) = object_cache().lock() {
        guard.remove(path);
    }
}

/// Read a JSON object file using a lightweight `(len, mtime)` in-memory cache so
/// frequent read-only lookups avoid re-reading and re-parsing unchanged config files.
pub fn read_object_cached(path: &Path) -> Result<Arc<Value>> {
    let stamp = file_stamp(path);
    {
        let guard = object_cache().lock().unwrap_or_else(|p| p.into_inner());
        if let Some((cached_stamp, value)) = guard.get(path) {
            if *cached_stamp == stamp {
                return Ok(Arc::clone(value));
            }
        }
    }
    let parsed = Arc::new(read_object(path)?);
    let post_stamp = file_stamp(path);
    if post_stamp == stamp {
        let mut guard = object_cache().lock().unwrap_or_else(|p| p.into_inner());
        if guard.len() >= 128 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), (stamp, Arc::clone(&parsed)));
    }
    Ok(parsed)
}

static MINING_DEFAULTS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/mining-defaults.json")).expect("embedded mining defaults")
});

pub fn default_stats() -> &'static Value {
    &MINING_DEFAULTS["stats"]
}

pub fn read_object(path: &Path) -> Result<Value> {
    match fs::read_to_string(path) {
        Ok(text) => {
            let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
            if !value.is_object() {
                return Err(format!("Expected an object in {}", path.display()));
            }
            Ok(value)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(e) => Err(format!("Cannot read {}: {e}", path.display())),
    }
}

/// Writers use a separate lock file because atomic replacement changes the
/// document's file identity. The lock covers the entire read/modify/write.
pub fn with_lock<T>(path: &Path, action: impl FnOnce() -> Result<T>) -> Result<T> {
    fs::create_dir_all(path.parent().ok_or("Missing parent directory")?)
        .map_err(|e| e.to_string())?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("json.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    action()
}

/// Publish complete, flushed bytes without deleting the old destination first.
pub fn write_atomic(path: &Path, value: &Value) -> Result<()> {
    let directory = path.parent().ok_or("Missing parent directory")?;
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let temporary = directory.join(format!(".settings-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
        file.write_all(&bytes)
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        publish_flushed(&temporary, path)
    })();
    let _ = fs::remove_file(temporary);
    invalidate_object_cache(path);
    result
}

/// Atomically publish a staged file whose contents have already been flushed.
pub fn publish_flushed(from: &Path, to: &Path) -> Result<()> {
    replace(from, to)?;
    #[cfg(unix)]
    fs::File::open(to.parent().ok_or("Missing destination directory")?)
        .and_then(|file| file.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(not(windows))]
fn replace(from: &Path, to: &Path) -> Result<()> {
    fs::rename(from, to).map_err(|e| e.to_string())
}
#[cfg(windows)]
fn replace(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    // write_atomic stages beside the destination. Give Win32 extended-length
    // paths even on the first write, when only the temporary file exists.
    let from = from.canonicalize().map_err(|e| e.to_string())?;
    let to = from.with_file_name(to.file_name().ok_or("Missing file name")?);
    let source: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    // Readers can briefly prevent replacement. Keep the flushed source and
    // the original destination intact between attempts.
    let mut delays = [40, 80, 160, 320, 640].into_iter();
    loop {
        if unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } != 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if matches!(error.raw_os_error(), Some(5 | 32 | 33)) {
            if let Some(delay) = delays.next() {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                continue;
            }
        }
        return Err(format!("Could not replace {}: {error}", to.display()));
    }
}
