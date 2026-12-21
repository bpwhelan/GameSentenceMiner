//! Shared dynamic ONNX Runtime loader for GSM OCR and VAD crates.
//!
//! All ONNX consumers (`gsm-overlay`, `gsm-mining`, and `src-tauri`) call
//! [`ensure_initialized`] before creating an `ort::session::Session`. Using
//! `ort`'s `load-dynamic` feature avoids statically linking ~49 MiB of C++
//! ONNX Runtime code into `gsm-desktop`, speeds up Rust builds, and keeps the
//! runtime library distinct from Windows Snipping Tool OneOCR's bundled
//! `onnxruntime.dll` (which can be loaded into the same process).

use std::{
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
};

/// Pinned ONNX Runtime version staged by `scripts/prepare-onnxruntime.mjs`.
pub const VERSION: &str = "1.24.2";

/// Dynamic library filename expected by GSM on the current platform.
///
/// On Windows, the Microsoft-signed DLL is intentionally renamed to
/// `gsm_onnxruntime.dll` so Win32's basename-based loader never collides with
/// Windows Snipping Tool OneOCR's older `onnxruntime.dll` in the same process.
#[cfg(target_os = "windows")]
pub const LIBRARY_NAME: &str = "gsm_onnxruntime.dll";

#[cfg(target_os = "macos")]
pub const LIBRARY_NAME: &str = "libonnxruntime.1.24.2.dylib";

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const LIBRARY_NAME: &str = "libonnxruntime.so";

static RUNTIME_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
static INITIALIZED: OnceLock<Result<PathBuf, String>> = OnceLock::new();

/// Configure the directory containing the staged ONNX Runtime library (for
/// example `<app_root>/native/onnxruntime`). Call during desktop startup before
/// creating any ONNX sessions.
pub fn set_runtime_directory(dir: impl Into<PathBuf>) {
    let mut guard = RUNTIME_DIR.write().unwrap_or_else(|e| e.into_inner());
    *guard = Some(dir.into());
}

fn push_candidate(candidates: &mut Vec<PathBuf>, path: PathBuf) {
    if !candidates.contains(&path) {
        candidates.push(path);
    }
}

fn resolve_from_candidates(
    env_override: Option<&std::ffi::OsStr>,
    configured_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    app_root_env: Option<&std::ffi::OsStr>,
    smoke_app_env: Option<&std::ffi::OsStr>,
    cwd: Option<&Path>,
) -> Result<PathBuf, Vec<PathBuf>> {
    let mut searched = Vec::new();

    if let Some(raw) = env_override.filter(|v| !v.is_empty()) {
        let override_path = PathBuf::from(raw);
        if override_path.is_file() {
            return Ok(override_path);
        }
        push_candidate(&mut searched, override_path.clone());
        let nested = override_path.join(LIBRARY_NAME);
        if nested.is_file() {
            return Ok(nested);
        }
        push_candidate(&mut searched, nested);
    }

    if let Some(dir) = configured_dir {
        let candidate = if dir.file_name().is_some_and(|n| n == LIBRARY_NAME) {
            dir.to_path_buf()
        } else {
            dir.join(LIBRARY_NAME)
        };
        if candidate.is_file() {
            return Ok(candidate);
        }
        push_candidate(&mut searched, candidate);
    }

    if let Some(exe_dir) = exe_dir {
        #[cfg(target_os = "macos")]
        {
            // Signed macOS .app bundle layout: Contents/MacOS/<exe> -> Contents/Frameworks/<dylib>
            if let Some(contents) = exe_dir.parent() {
                for candidate in [
                    contents.join("Frameworks").join(LIBRARY_NAME),
                    contents
                        .join("Resources/app/native/onnxruntime")
                        .join(LIBRARY_NAME),
                ] {
                    if candidate.is_file() {
                        return Ok(candidate);
                    }
                    push_candidate(&mut searched, candidate);
                }
            }
        }

        // Packaged Windows/Linux layouts (NSIS, portable ZIP, AppImage, .deb, smoke fixtures)
        for candidate in [
            exe_dir.join("app/native/onnxruntime").join(LIBRARY_NAME),
            exe_dir.join("native/onnxruntime").join(LIBRARY_NAME),
            exe_dir.join(LIBRARY_NAME),
        ] {
            if candidate.is_file() {
                return Ok(candidate);
            }
            push_candidate(&mut searched, candidate);
        }
    }

    for env_dir in [app_root_env, smoke_app_env].into_iter().flatten() {
        if env_dir.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(env_dir)
            .join("native/onnxruntime")
            .join(LIBRARY_NAME);
        if candidate.is_file() {
            return Ok(candidate);
        }
        push_candidate(&mut searched, candidate);
    }

    // Development checkout fallback so `cargo test` and `tauri dev` work without extra env vars.
    let manifest_fallback = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../onnxruntime")
        .join(LIBRARY_NAME);
    if manifest_fallback.is_file() {
        return Ok(manifest_fallback);
    }
    push_candidate(&mut searched, manifest_fallback);

    if let Some(mut dir) = cwd.map(Path::to_path_buf) {
        for _ in 0..6 {
            let candidate = dir.join("native/onnxruntime").join(LIBRARY_NAME);
            if candidate.is_file() {
                return Ok(candidate);
            }
            push_candidate(&mut searched, candidate);
            if !dir.pop() {
                break;
            }
        }
    }

    Err(searched)
}

/// Locate the ONNX Runtime dynamic library on disk.
pub fn resolve_library_path() -> Result<PathBuf, String> {
    let env_override = std::env::var_os("ORT_DYLIB_PATH");
    let configured = RUNTIME_DIR
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let app_root_env = std::env::var_os("GSM_APP_ROOT");
    let smoke_app_env = std::env::var_os("GSM_SMOKE_APP_DIR");
    let cwd = std::env::current_dir().ok();

    resolve_from_candidates(
        env_override.as_deref(),
        configured.as_deref(),
        exe_dir.as_deref(),
        app_root_env.as_deref(),
        smoke_app_env.as_deref(),
        cwd.as_deref(),
    )
    .map_err(|searched| {
        let places = searched
            .iter()
            .take(6)
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        format!(
            "ONNX Runtime library ({LIBRARY_NAME}, v{VERSION}) was not found. \
             Run `node scripts/prepare-onnxruntime.mjs` in development or reinstall GSM. \
             Searched: {places}"
        )
    })
}

#[cfg(windows)]
mod windows_preflight {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, path::Path};
    use windows_sys::Win32::{
        Foundation::{ERROR_BAD_EXE_FORMAT, ERROR_MOD_NOT_FOUND, FreeLibrary, GetLastError},
        System::LibraryLoader::{
            LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LoadLibraryExW,
        },
    };

    const VC_REDIST_URL: &str = if cfg!(target_arch = "aarch64") {
        "https://aka.ms/vs/17/release/vc_redist.arm64.exe"
    } else {
        "https://aka.ms/vs/17/release/vc_redist.x64.exe"
    };

    const VC_RUNTIME: &[&str] = if cfg!(target_arch = "x86_64") {
        &["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"]
    } else {
        &["vcruntime140.dll", "msvcp140.dll"]
    };

    fn to_wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(Some(0)).collect()
    }

    fn try_load_system(dll: &str) -> bool {
        let wide = to_wide(OsStr::new(dll));
        // SAFETY: `wide` is null-terminated; flags restrict search to standard system/app dirs.
        let handle = unsafe {
            LoadLibraryExW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            )
        };
        if !handle.is_null() {
            // SAFETY: `handle` was returned by `LoadLibraryExW`.
            unsafe {
                FreeLibrary(handle);
            }
            true
        } else {
            false
        }
    }

    /// Probe loading the DLL using safe per-call flags (never mutating the
    /// process-wide DLL search path shared with WebView2 and OneOCR) so missing
    /// VC++ Redistributable or architecture mismatches yield clear diagnostics.
    pub fn check(library: &Path) -> Result<(), String> {
        let wide = to_wide(library.as_os_str());
        // SAFETY: `wide` is null-terminated; per-call search flags do not modify global loader state.
        let handle = unsafe {
            LoadLibraryExW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            )
        };
        if !handle.is_null() {
            // SAFETY: `handle` was returned by `LoadLibraryExW`; `ort::init_from` owns the live handle.
            unsafe {
                FreeLibrary(handle);
            }
            return Ok(());
        }
        // SAFETY: `GetLastError` retrieves the failure code of the immediately preceding Win32 call.
        let code = unsafe { GetLastError() };
        if code == ERROR_MOD_NOT_FOUND {
            let missing: Vec<&str> = VC_RUNTIME
                .iter()
                .copied()
                .filter(|dll| !try_load_system(dll))
                .collect();
            if !missing.is_empty() {
                return Err(format!(
                    "Microsoft Visual C++ Redistributable is missing ({}), so ONNX Runtime ({}) cannot load. \
                     Install it from {VC_REDIST_URL} and restart GSM.",
                    missing.join(", "),
                    library.display()
                ));
            }
            return Err(format!(
                "Could not load ONNX Runtime at {}: a required DLL dependency is missing (Win32 error {code}).",
                library.display()
            ));
        }
        if code == ERROR_BAD_EXE_FORMAT {
            return Err(format!(
                "ONNX Runtime at {} was built for a different CPU architecture.",
                library.display()
            ));
        }
        Err(format!(
            "Could not load ONNX Runtime at {} (Win32 error {code}).",
            library.display()
        ))
    }
}

/// Ensure the process-wide dynamic ONNX Runtime library is loaded and
/// initialized via `ort::init_from`. Safe to call repeatedly across threads.
pub fn ensure_initialized() -> Result<&'static Path, String> {
    let result = INITIALIZED.get_or_init(|| {
        let library = resolve_library_path()?;
        #[cfg(windows)]
        windows_preflight::check(&library)?;

        let init = std::panic::catch_unwind(|| {
            ort::init_from(&library).map(|builder| {
                let _ = builder.commit();
            })
        })
        .map_err(|_| {
            format!(
                "ONNX Runtime panicked while loading {} (expected v{VERSION}).",
                library.display()
            )
        })?;

        init.map_err(|e| format!("Failed to initialize ONNX Runtime {}: {e}", library.display()))?;
        Ok(library)
    });

    result.as_deref().map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_override_then_configured_dir_then_packaged_layout() {
        let temp = tempfile::tempdir().unwrap();
        let override_dir = temp.path().join("override");
        let configured_dir = temp.path().join("configured");
        let exe_dir = temp.path().join("install");
        std::fs::create_dir_all(&override_dir).unwrap();
        std::fs::create_dir_all(&configured_dir).unwrap();
        std::fs::create_dir_all(exe_dir.join("app/native/onnxruntime")).unwrap();

        let override_lib = override_dir.join(LIBRARY_NAME);
        let configured_lib = configured_dir.join(LIBRARY_NAME);
        let packaged_lib = exe_dir.join("app/native/onnxruntime").join(LIBRARY_NAME);
        std::fs::write(&override_lib, b"override").unwrap();
        std::fs::write(&configured_lib, b"configured").unwrap();
        std::fs::write(&packaged_lib, b"packaged").unwrap();

        let found = resolve_from_candidates(
            Some(override_lib.as_os_str()),
            Some(&configured_dir),
            Some(&exe_dir),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(found, override_lib);

        let found = resolve_from_candidates(
            None,
            Some(&configured_dir),
            Some(&exe_dir),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(found, configured_lib);

        let found =
            resolve_from_candidates(None, None, Some(&exe_dir), None, None, None).unwrap();
        assert_eq!(found, packaged_lib);
    }

    #[test]
    fn initializes_staged_onnx_runtime_when_present() {
        let path = resolve_library_path().expect(
            "ONNX Runtime should be staged in native/onnxruntime/ before running tests",
        );
        let loaded = ensure_initialized().expect("dynamic ONNX Runtime should load cleanly");
        assert_eq!(loaded, path.as_path());
        assert!(
            ort::info().contains("ORT Build Info"),
            "unexpected ort::info(): {}",
            ort::info()
        );
    }
}
