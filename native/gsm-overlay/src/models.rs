use anyhow::{Context, Result, ensure};

/// Resolve dependencies beside the selected OCR DLL without changing the
/// desktop process's DLL search path (WebView2 and other engines share it).
/// # Safety
/// The caller must uphold the loaded library's ABI and lifetime requirements.
pub unsafe fn load_library(path: &std::path::Path) -> Result<libloading::Library> {
    #[cfg(windows)]
    {
        Ok(
            unsafe { libloading::os::windows::Library::load_with_flags(path, 0x100 | 0x1000)? }
                .into(),
        )
    }
    #[cfg(not(windows))]
    {
        Ok(unsafe { libloading::Library::new(path)? })
    }
}
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

pub fn home() -> Result<PathBuf> {
    dirs::home_dir().context("Cannot determine home directory")
}

pub fn http_client() -> Result<reqwest::blocking::Client> {
    gsm_downloads::ensure_tls_provider();
    Ok(reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .user_agent("GameSentenceMiner-Rust-OCR/0.1")
        .build()?)
}

pub fn download(url: &str, destination: &Path) -> Result<()> {
    gsm_downloads::download(url, destination, None, gsm_downloads::MAX_BYTES, &|_, _| {})
        .map_err(anyhow::Error::msg)
}

pub fn model(root: &Path, repo: &str, name: &str) -> Result<PathBuf> {
    let destination = root.join(name);
    if destination.is_file() {
        return Ok(destination);
    }
    // Reuse data from an earlier GSM installation without importing any Python packages.
    let cache = std::env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".cache/huggingface/hub"));
    let snapshots = cache
        .join(format!("models--{}", repo.replace('/', "--")))
        .join("snapshots");
    if let Ok(entries) = std::fs::read_dir(snapshots) {
        for entry in entries.flatten() {
            let candidate = entry.path().join(name);
            if candidate.is_file() {
                std::fs::create_dir_all(root)?;
                std::fs::copy(candidate, &destination)?;
                return Ok(destination);
            }
        }
    }
    download(
        &format!("https://huggingface.co/{repo}/resolve/main/{name}"),
        &destination,
    )?;
    Ok(destination)
}

pub fn verify_sha256(path: &Path, expected: &str) -> Result<()> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    ensure!(
        format!("{:x}", hasher.finalize()) == expected,
        "Model checksum failed: {}",
        path.display()
    );
    Ok(())
}

/// Preserve existing files on a failed download or validation. Models are
/// immutable at their pinned revision and shared with earlier GSM installs.
pub fn pinned_model(
    root: &Path,
    repo: &str,
    revision: &str,
    name: &str,
    digest: &str,
) -> Result<PathBuf> {
    let destination = root.join(name);
    if destination.is_file() {
        verify_sha256(&destination, digest)?;
        return Ok(destination);
    }
    std::fs::create_dir_all(root)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(format!("{name}.lock")))?;
    lock.try_lock()
        .context("This model is being installed by another GSM operation; retry shortly")?;
    if destination.is_file() {
        verify_sha256(&destination, digest)?;
        return Ok(destination);
    }
    let cache = std::env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".cache/huggingface/hub"));
    let cached = cache
        .join(format!("models--{}", repo.replace('/', "--")))
        .join("snapshots")
        .join(revision)
        .join(name);
    if cached.is_file() {
        verify_sha256(&cached, digest)?;
        let temporary = tempfile::NamedTempFile::new_in(root)?;
        std::fs::copy(cached, temporary.path())?;
        verify_sha256(temporary.path(), digest)?;
        temporary.as_file().sync_all()?;
        temporary.persist(&destination)?;
    } else {
        gsm_downloads::download(
            &format!("https://huggingface.co/{repo}/resolve/{revision}/{name}"),
            &destination,
            Some(digest),
            gsm_downloads::MAX_BYTES,
            &|_, _| {},
        )
        .map_err(anyhow::Error::msg)?;
    }
    Ok(destination)
}

fn extract_archive(url: &str, root: &Path) -> Result<()> {
    std::fs::create_dir_all(root)?;
    let archive_path = root.join(format!("download-{}.zip", uuid::Uuid::new_v4()));
    download(url, &archive_path)?;
    let result = (|| -> Result<()> {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&archive_path)?)?;
        for i in 0..archive.len() {
            let mut item = archive.by_index(i)?;
            if item.is_dir() {
                continue;
            }
            let relative = item
                .enclosed_name()
                .context("Unsafe path in OCR model archive")?;
            let output = root.join(relative);
            std::fs::create_dir_all(output.parent().context("Missing archive parent")?)?;
            let mut bytes = Vec::new();
            item.read_to_end(&mut bytes)?;
            let tmp = output.with_extension("part");
            std::fs::write(&tmp, bytes)?;
            std::fs::rename(tmp, output)?;
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(archive_path);
    result
}

#[cfg(windows)]
pub mod oneocr;

fn find_screenai_library(root: &Path, os: &str) -> Option<PathBuf> {
    let names: &[&str] = match os {
        "windows" => &["chrome_screen_ai.dll"],
        "macos" => &["libchromescreenai.dylib", "libchromescreenai.so"],
        _ => &["libchromescreenai.so"],
    };
    [root.to_owned(), root.join("resources")]
        .into_iter()
        .filter(|dir| dir.join("files_list_ocr.txt").is_file())
        .find_map(|dir| {
            names
                .iter()
                .map(|name| dir.join(name))
                .find(|p| p.is_file())
        })
}

pub(crate) fn ensure_screenai_library() -> Result<PathBuf> {
    let root = home()?.join(".config/screen_ai");
    let find = || find_screenai_library(&root, std::env::consts::OS);
    if let Some(path) = find() {
        return Ok(path);
    }
    let platform = if cfg!(windows) {
        "windows-amd64"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "mac-arm64"
        } else {
            "mac-amd64"
        }
    } else {
        "linux"
    };
    extract_archive(
        &format!("https://r2.gamesentenceminer.com/screenai/screen-ai-{platform}.zip"),
        &root,
    )?;
    find().context("ScreenAI archive is missing its runtime or manifest")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_screenai_accepts_the_archive_name_and_prefers_an_existing_dylib() {
        let root = tempfile::tempdir().unwrap();
        let resources = root.path().join("resources");
        std::fs::create_dir(&resources).unwrap();
        std::fs::write(resources.join("files_list_ocr.txt"), []).unwrap();

        let so = resources.join("libchromescreenai.so");
        std::fs::write(&so, []).unwrap();
        assert_eq!(
            find_screenai_library(root.path(), "macos"),
            Some(so.clone())
        );

        let dylib = resources.join("libchromescreenai.dylib");
        std::fs::write(&dylib, []).unwrap();
        assert_eq!(
            find_screenai_library(root.path(), "macos"),
            Some(dylib.clone())
        );
        std::fs::remove_file(so).unwrap();
        assert_eq!(find_screenai_library(root.path(), "macos"), Some(dylib));
    }

    #[test]
    fn screenai_requires_the_manifest_beside_the_library() {
        let root = tempfile::tempdir().unwrap();
        let resources = root.path().join("resources");
        std::fs::create_dir(&resources).unwrap();
        let library = root.path().join("libchromescreenai.so");
        std::fs::write(&library, []).unwrap();
        std::fs::write(resources.join("files_list_ocr.txt"), []).unwrap();
        assert_eq!(find_screenai_library(root.path(), "macos"), None);

        std::fs::write(root.path().join("files_list_ocr.txt"), []).unwrap();
        assert_eq!(find_screenai_library(root.path(), "macos"), Some(library));
    }
}
