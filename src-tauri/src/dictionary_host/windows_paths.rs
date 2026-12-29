//! Keep the original profile and extension locations for native file operations.
//! Some WebView2 components still impose MAX_PATH even with long paths enabled.

use super::{hex_lower, strip_windows_verbatim_prefix};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows::core::HSTRING;
use windows::Win32::Foundation::MAX_PATH;
use windows::Win32::Storage::FileSystem::GetShortPathNameW;

// Chromium appends 114 UTF-16 units for an extension's IndexedDB LevelDB
// manifest. Leave extra space for growing file numbers and blob paths.
const DATA_LIMIT: usize = 128;
// The longest bundled reader asset currently adds 65 units to its root.
const EXTENSION_LIMIT: usize = 180;

fn cache_dir() -> Result<PathBuf, String> {
    let cache = if std::env::var_os("GSM_SMOKE_TEST").is_some() {
        std::env::var_os("GSM_PROFILE_DIR").map(PathBuf::from)
    } else {
        dirs::cache_dir().map(|dir| dir.join("GameSentenceMiner"))
    }
    .ok_or("Cannot locate the local cache for WebView2 paths")?;
    Ok(strip_windows_verbatim_prefix(&cache))
}

fn cache_key(dir: &Path) -> String {
    let hash = Sha256::digest(dir.as_os_str().as_encoded_bytes());
    hex_lower(&hash[..10])
}

pub(super) fn extension_directory(
    dir: &Path,
    manifest: &serde_json::Value,
) -> Result<PathBuf, String> {
    // Unkeyed readers derive their Chromium ID from the literal registration
    // path. Changing that path would disconnect an existing library.
    if fits(dir, EXTENSION_LIMIT) || super::keyed_extension_id(manifest).is_none() {
        return Ok(dir.to_owned());
    }
    // The extension loader resolves aliases when it serves individual assets.
    // A manifest can load successfully while the extension page itself fails.
    // Stage only the reader code under a short physical path for keyed readers.
    let cache = cache_dir()?.join("WebViewReaders").join(cache_key(dir));
    if fits(&cache, EXTENSION_LIMIT) {
        return Ok(cache);
    }
    // A redirected local cache can itself be deeply nested.
    fs::create_dir_all(&cache).map_err(|e| format!("Cannot create {}: {e}", cache.display()))?;
    let target = fs::canonicalize(&cache).map_err(|e| e.to_string())?;
    short_name(&target, &target, EXTENSION_LIMIT).ok_or_else(|| {
        format!(
            "WebView2 reader cache path is too long: {}",
            cache.display()
        )
    })
}

fn fits(dir: &Path, limit: usize) -> bool {
    dir.as_os_str().encode_wide().count() <= limit
}

pub(super) fn manifest_too_long(dir: &Path) -> bool {
    !fits(&dir.join("manifest.json"), MAX_PATH as usize - 1)
}

fn short_name(dir: &Path, target: &Path, limit: usize) -> Option<PathBuf> {
    let long = HSTRING::from(dir.as_os_str());
    let mut buf = [0; MAX_PATH as usize];
    // SAFETY: the HSTRING stays alive for this call and Windows receives
    // the actual length of the writable UTF-16 buffer.
    let n = unsafe { GetShortPathNameW(&long, Some(&mut buf)) } as usize;
    if n == 0 || n >= buf.len() {
        return None;
    }
    // A successful call can still return a long path on a volume with
    // short name generation disabled.
    let path = strip_windows_verbatim_prefix(Path::new(&OsString::from_wide(&buf[..n])));
    (fits(&path, limit) && fs::canonicalize(&path).ok().as_deref() == Some(target)).then_some(path)
}

pub(super) fn data_directory(dir: &Path) -> Result<PathBuf, String> {
    let limit = DATA_LIMIT;
    if dir.is_absolute() && fits(dir, limit) {
        return Ok(dir.to_owned());
    }
    let target = fs::canonicalize(dir)
        .map_err(|e| format!("Cannot resolve WebView2 directory {}: {e}", dir.display()))?;
    let plain = strip_windows_verbatim_prefix(&target);
    if fits(&plain, limit) {
        return Ok(plain);
    }
    if let Some(short) = short_name(&target, &target, limit) {
        return Ok(short);
    }

    let root = cache_dir()?.join("WebViewPaths");
    junction_path(&target, &root, limit)
}

fn junction_path(target: &Path, root: &Path, limit: usize) -> Result<PathBuf, String> {
    // Keep the alias stable across windows and launches. Never repoint a
    // pre-existing path or let Chromium create a second, empty profile there.
    let path = root.join(cache_key(target));
    fs::create_dir_all(root)
        .map_err(|e| format!("Cannot create WebView2 path cache {}: {e}", root.display()))?;
    match junction::create(target, &path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => {
            return Err(format!(
                "Cannot link {} to {}: {e}",
                path.display(),
                target.display()
            ))
        }
    }
    if !junction::exists(&path).unwrap_or(false)
        || fs::canonicalize(&path).ok().as_deref() != Some(target)
    {
        return Err(format!(
            "WebView2 link {} does not resolve to {}",
            path.display(),
            target.display()
        ));
    }
    if fits(&path, limit) {
        return Ok(path);
    }
    short_name(&path, target, limit).ok_or_else(|| {
        format!(
            "WebView2 path is too long even through the local cache: {}",
            path.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn uses_windows_utf16_limits_and_leaves_normal_paths_alone() {
        let dir = Path::new(r"C:\Users\日本語\😀\tauri-webview");
        let units = dir.to_str().unwrap().encode_utf16().count();
        assert!(fits(dir, units));
        assert!(!fits(dir, units - 1));
        assert_eq!(data_directory(dir).unwrap(), dir);
        assert_eq!(
            extension_directory(dir, &serde_json::json!({"key": "AQID"})).unwrap(),
            dir
        );
    }

    #[test]
    fn keyless_reader_keeps_its_original_registration_path() {
        let dir = Path::new(r"C:\Games")
            .join("nested/".repeat(30))
            .join("yomitan");
        assert_eq!(
            extension_directory(&dir, &serde_json::json!({})).unwrap(),
            dir
        );
        assert_ne!(
            extension_directory(&dir, &serde_json::json!({"key": "AQID"})).unwrap(),
            dir
        );
    }

    #[test]
    fn fallback_keeps_data_and_distinct_profiles_in_place() {
        let temp = tempdir().unwrap();
        let cache = temp.path().join("links");
        let deep = temp
            .path()
            .join("日本語 reader")
            .join("subdir01/".repeat(32));
        let mut aliases = Vec::new();
        for name in ["one", "two"] {
            let dir = deep.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("options"), name).unwrap();
            let target = fs::canonicalize(&dir).unwrap();
            assert!(short_name(&target, &target, DATA_LIMIT).is_none());
            let alias = junction_path(&target, &cache, DATA_LIMIT).unwrap();
            assert!(fits(&alias, DATA_LIMIT));
            assert_eq!(fs::read_to_string(alias.join("options")).unwrap(), name);
            fs::write(alias.join("added"), name).unwrap();
            assert_eq!(fs::read_to_string(dir.join("added")).unwrap(), name);
            assert_eq!(junction_path(&target, &cache, DATA_LIMIT).unwrap(), alias);
            aliases.push(alias);
        }
        assert_ne!(aliases[0], aliases[1]);
    }

    #[test]
    fn fallback_refuses_to_reuse_an_unrelated_folder_or_junction() {
        let temp = tempdir().unwrap();
        let cache = temp.path().join("links");
        let dir = temp.path().join("profile");
        let other = temp.path().join("other");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&other).unwrap();
        let target = fs::canonicalize(&dir).unwrap();
        let alias = junction_path(&target, &cache, DATA_LIMIT).unwrap();
        fs::remove_dir(&alias).unwrap();
        junction::create(&other, &alias).unwrap();
        assert!(junction_path(&target, &cache, DATA_LIMIT).is_err());
        assert_eq!(
            fs::canonicalize(&alias).unwrap(),
            fs::canonicalize(&other).unwrap()
        );
        fs::remove_dir(&alias).unwrap();
        fs::create_dir(&alias).unwrap();
        fs::write(alias.join("keep"), "untouched").unwrap();
        assert!(junction_path(&target, &cache, DATA_LIMIT).is_err());
        assert_eq!(fs::read_to_string(alias.join("keep")).unwrap(), "untouched");
    }
}
