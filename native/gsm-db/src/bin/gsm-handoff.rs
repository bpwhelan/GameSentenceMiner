//! Runs inside the per-user Windows installer to prepare the Electron -> Tauri
//! migration and remove retired Electron / legacy beta installations.
use gsm_db::{backup, Result};
use gsm_settings::paths::{
    default_base_dir, installed, normalize_data_dir, owocr_config_path, pointer_file_path,
    same_directory,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[cfg_attr(not(windows), allow(dead_code))]
const ELECTRON_UNINSTALL_PATHS: [(&str, bool); 3] = [
    (
        r"HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\3de24769-8950-58da-81a5-294931fe92a6",
        false,
    ),
    (
        r"HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\3de24769-8950-58da-81a5-294931fe92a6",
        true,
    ),
    (
        r"HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\3de24769-8950-58da-81a5-294931fe92a6",
        true,
    ),
];
#[cfg_attr(not(windows), allow(dead_code))]
const LEGACY_BETA_UNINSTALL_PATH: &str =
    r"HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\GSM";
#[cfg_attr(not(windows), allow(dead_code))]
const LEGACY_BETA_MANU_PATH: &str = r"HKCU:\Software\Beangate\GSM";

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UninstallEntry {
    #[serde(default)]
    display_version: String,
    #[serde(default)]
    display_icon: String,
    #[serde(default)]
    uninstall_string: String,
    #[serde(default)]
    quiet_uninstall_string: String,
    #[serde(default)]
    install_location: String,
    #[serde(default)]
    publisher: String,
    #[serde(default)]
    main_binary_name: String,
}

fn save_file(source: &Path, target: &Path) -> Result<()> {
    if source.try_exists()? {
        fs::create_dir_all(target.parent().ok_or("Missing backup directory")?)?;
        let mut output = fs::File::create(target)?;
        std::io::copy(&mut fs::File::open(source)?, &mut output)?;
        output.sync_all()?;
    }
    Ok(())
}

fn save_database(source: &Path, target: &Path) -> Result<()> {
    if source.try_exists()? {
        backup::snapshot(source, target).map_err(|error| {
            let detail = match error.downcast_ref::<rusqlite::Error>() {
                Some(rusqlite::Error::SqliteFailure(code, _))
                    if matches!(
                        code.code,
                        rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt
                    ) =>
                {
                    "SQLite reported an invalid or damaged database".to_owned()
                }
                _ => error.to_string(),
            };
            format!("Could not back up {}. {detail}", source.display())
        })?;
    }
    Ok(())
}

fn stage_data(data: &Path) -> Result<tempfile::TempDir> {
    let parent = data.join("backup/electron-handoff");
    fs::create_dir_all(&parent)?;
    let staging = tempfile::Builder::new()
        .prefix(".pending-")
        .tempdir_in(&parent)?;
    for name in [
        "config.json",
        "electron/config.json",
        "owocr_config_gsm.ini",
    ] {
        save_file(&data.join(name), &staging.path().join(name))?;
    }
    save_database(&data.join("gsm.db"), &staging.path().join("gsm.db"))?;
    Ok(staging)
}

fn prepare(
    pointer: &Path,
    default: &Path,
    installed_ocr: &Path,
    profile: Option<&Path>,
    from: &str,
    to: &str,
) -> Result<PathBuf> {
    // Read both generations of pointer without performing the normal first-launch repair.
    let legacy = default.join("data_dir.json");
    let effective = if pointer.try_exists()? {
        pointer
    } else {
        &legacy
    };
    let settings = gsm_settings::read_object(effective)?;
    if effective.try_exists()? {
        normalize_data_dir(
            settings["dataDir"]
                .as_str()
                .ok_or("Invalid GSM data directory pointer")?,
        )?;
    }
    let active = installed(pointer, default, false)?;
    let staging = stage_data(&active)?;
    let stage = staging.path();
    save_file(pointer, &stage.join("bootstrap/data_dir.json"))?;
    save_file(&legacy, &stage.join("legacy/data_dir.json"))?;
    save_file(installed_ocr, &stage.join("global/owocr_config_gsm.ini"))?;
    let previous = match settings.get("legacyDatabaseDir").and_then(|v| v.as_str()) {
        Some(raw) => Some(normalize_data_dir(raw)?),
        None if effective == legacy => Some(default.to_owned()),
        None => None,
    };
    if let Some(other) = &previous {
        if !same_directory(other, &active) {
            save_database(&other.join("gsm.db"), &stage.join("legacy-gsm.db"))?;
        }
    }
    gsm_settings::write_atomic(
        &stage.join("snapshot.json"),
        &json!({
            "sourceVersion": from, "targetVersion": to, "dataDir": active,
            "pointer": pointer, "legacyPointer": legacy, "legacyDatabaseDir": previous,
            "globalOwocrConfig": installed_ocr
        }),
    )?;
    // Electron exports the absolute -profile path to its children. Keep that
    // profile's data in its own folder and verify both backups before publishing.
    if let Some(dir) = profile.filter(|dir| !same_directory(dir, &active)) {
        if !dir.is_dir() {
            return Err(format!("GSM profile folder is unavailable: {}", dir.display()).into());
        }
        let profile_stage = stage_data(dir)?;
        gsm_settings::write_atomic(
            &profile_stage.path().join("snapshot.json"),
            &json!({"sourceVersion": from, "targetVersion": to, "dataDir": dir, "profile": true}),
        )?;
        publish_snapshot(profile_stage.path())?;
    }
    publish_snapshot(stage)
}

fn publish_snapshot(stage: &Path) -> Result<PathBuf> {
    let name = stage
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Missing backup name")?;
    let complete = stage.with_file_name(format!(
        "{}-{}",
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        name.trim_start_matches(".pending-")
    ));
    fs::rename(stage, &complete)?;
    Ok(complete)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_windows_absolute(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/'))
        || raw.starts_with(r"\\")
}

#[cfg_attr(not(windows), allow(dead_code))]
fn ends_with_exe(raw: &str) -> bool {
    raw.as_bytes()
        .last_chunk::<4>()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(b".exe"))
}

/// Parses a Windows `UninstallString` / `QuietUninstallString` into `(executable, args)`.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_uninstaller_command(raw: &str) -> Option<(PathBuf, Vec<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (exe_str, rest) = if let Some(after_quote) = trimmed.strip_prefix('"') {
        let close = after_quote.find('"')?;
        (&after_quote[..close], after_quote[close + 1..].trim())
    } else if ends_with_exe(trimmed) {
        (trimmed, "")
    } else {
        let lower = trimmed.to_ascii_lowercase();
        let idx = lower.find(".exe ").or_else(|| lower.find(".exe\t"))?;
        (&trimmed[..idx + 4], trimmed[idx + 5..].trim())
    };
    let exe_str = exe_str.trim();
    if !is_windows_absolute(exe_str) || !ends_with_exe(exe_str) {
        return None;
    }
    let args = rest
        .split_whitespace()
        .filter(|arg| !arg.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    Some((PathBuf::from(exe_str), args))
}

/// Parses a Windows Uninstall `DisplayIcon` string (which may be quoted and/or
/// end with an icon resource index like `,0`) into an executable path.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_display_icon_path(raw: &str) -> Option<PathBuf> {
    let mut text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if let Some(stripped) = text.strip_prefix('"') {
        if let Some(close) = stripped.find('"') {
            text = &stripped[..close];
        } else {
            text = stripped.trim_end_matches('"');
        }
    }
    if let Some((before_comma, suffix)) = text.rsplit_once(',') {
        let suffix = suffix.trim();
        if !suffix.is_empty()
            && suffix
                .strip_prefix('-')
                .unwrap_or(suffix)
                .chars()
                .all(|c| c.is_ascii_digit())
        {
            text = before_comma.trim().trim_matches('"');
        }
    }
    if !is_windows_absolute(text) || !ends_with_exe(text) {
        return None;
    }
    Some(PathBuf::from(text))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_install_location(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() || !is_windows_absolute(trimmed) {
        return None;
    }
    Some(PathBuf::from(trimmed))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_dir_for_compare(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy();
    let stripped = text
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .unwrap_or_else(|| text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned());
    let mut normalized = stripped.replace('/', "\\");
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    #[cfg(windows)]
    {
        normalized.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalized
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn dirs_overlap(a: &Path, b: &Path) -> bool {
    let a = normalize_dir_for_compare(a);
    let b = normalize_dir_for_compare(b);
    if a == b {
        return true;
    }
    let a_prefix = if a.ends_with('\\') {
        a.clone()
    } else {
        format!("{a}\\")
    };
    let b_prefix = if b.ends_with('\\') {
        b.clone()
    } else {
        format!("{b}\\")
    };
    a.starts_with(&b_prefix) || b.starts_with(&a_prefix)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_legacy_gsm_beta(entry: &UninstallEntry) -> bool {
    entry.publisher.trim().eq_ignore_ascii_case("Beangate")
        && entry
            .main_binary_name
            .trim()
            .eq_ignore_ascii_case("gsm-desktop.exe")
}

#[cfg_attr(not(windows), allow(dead_code))]
fn electron_uninstall_mode_arg(is_hklm: bool, args: &[String]) -> &'static str {
    if is_hklm || args.iter().any(|arg| arg.eq_ignore_ascii_case("/allusers")) {
        "/allusers"
    } else {
        "/currentuser"
    }
}

fn ensure_install_dir_separate(install: &Path, existing_dir: &Path, label: &str) -> Result<()> {
    if dirs_overlap(install, existing_dir) {
        return Err(format!("Choose an installation folder separate from {label}.").into());
    }
    Ok(())
}

fn inherited_profile() -> Result<Option<PathBuf>> {
    Ok(std::env::var_os("GSM_PROFILE_DIR")
        .filter(|path| !path.is_empty())
        .map(|path| normalize_data_dir(&path.to_string_lossy()))
        .transpose()?)
}

// A snapshot in a directory that the old uninstaller may delete is not a backup.
#[cfg(any(windows, test))]
fn check_retired_dir(retired: &Path, installed_data: &Path, profile: Option<&Path>) -> Result<()> {
    let retired_path = normalize_dir_for_compare(retired);
    let prefix = format!("{}\\", retired_path.trim_end_matches('\\'));
    for data in std::iter::once(installed_data).chain(profile) {
        let data_path = normalize_dir_for_compare(data);
        if data_path == retired_path || data_path.starts_with(&prefix) {
            return Err(format!(
                "GSM data: {} (inside {})",
                data.display(),
                retired.display()
            )
            .into());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn check_removal_data(retired: &Path) -> Result<()> {
    let data = installed(&pointer_file_path()?, &default_base_dir()?, false)?;
    check_retired_dir(retired, &data, inherited_profile()?.as_deref())
}

#[cfg(any(windows, test))]
fn check_electron_uninstaller(entry: &UninstallEntry) -> Result<(PathBuf, Vec<String>)> {
    let (uninstaller, args) = parse_uninstaller_command(&entry.uninstall_string)
        .or_else(|| parse_uninstaller_command(&entry.quiet_uninstall_string))
        .ok_or("Electron's uninstaller entry is invalid or incomplete.")?;
    if !uninstaller.is_file() {
        return Err(format!(
            "Electron's uninstaller was not found at {}.",
            uninstaller.display()
        )
        .into());
    }
    Ok((uninstaller, args))
}

fn run_prepare(from: &str, to: &str, install: &str, electron: &str) -> Result<()> {
    let install = fs::canonicalize(install)?;
    let electron = Path::new(electron);
    if electron.is_file() {
        let original = electron.parent().ok_or("Missing Electron directory")?;
        ensure_install_dir_separate(&install, original, "Electron")?;
        #[cfg(windows)]
        wait_for_process_exit(
            electron,
            "Exit GameSentenceMiner from its tray menu and retry.",
        )?;
    }
    #[cfg(windows)]
    {
        for (reg_path, _) in ELECTRON_UNINSTALL_PATHS {
            if let Some(entry) = query_uninstall_entry(reg_path)? {
                if let Some(dir) = entry_install_dir(&entry) {
                    ensure_install_dir_separate(&install, &dir, "Electron")?;
                    check_removal_data(&dir)?;
                }
                if let Some(exe) = parse_display_icon_path(&entry.display_icon) {
                    if exe.is_file() {
                        // Stop before installing a second desktop if cleanup is already impossible.
                        check_electron_uninstaller(&entry)?;
                        wait_for_process_exit(
                            &exe,
                            "Exit GameSentenceMiner from its tray menu and retry.",
                        )?;
                    }
                }
            }
        }
        if let Some(entry) = query_uninstall_entry(LEGACY_BETA_UNINSTALL_PATH)? {
            if is_legacy_gsm_beta(&entry) {
                if let Some(dir) = entry_install_dir(&entry) {
                    ensure_install_dir_separate(&install, &dir, "the previous GSM installation")?;
                }
            }
        }
    }
    let default = default_base_dir()?;
    let profile = inherited_profile()?;
    let location = prepare(
        &pointer_file_path()?,
        &default,
        &owocr_config_path(&default, false)?,
        profile.as_deref(),
        from,
        to,
    )?;
    println!("{}", location.display());
    Ok(())
}

fn run_check_legacy_beta(install: &str, beta_exe: &str) -> Result<()> {
    let install = fs::canonicalize(install)?;
    let beta_exe = Path::new(beta_exe);
    if let Some(dir) = beta_exe.parent() {
        if !dir.as_os_str().is_empty() {
            ensure_install_dir_separate(&install, dir, "the previous GSM installation")?;
        }
    }
    #[cfg(windows)]
    {
        for (reg_path, _) in ELECTRON_UNINSTALL_PATHS {
            if let Some(entry) = query_uninstall_entry(reg_path)? {
                if let Some(dir) = entry_install_dir(&entry) {
                    ensure_install_dir_separate(&install, &dir, "Electron")?;
                }
            }
        }
        if beta_exe.is_file() {
            wait_for_process_exit(beta_exe, "Exit GSM from its tray menu and retry.")?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn entry_install_dir(entry: &UninstallEntry) -> Option<PathBuf> {
    parse_uninstaller_command(&entry.uninstall_string)
        .or_else(|| parse_uninstaller_command(&entry.quiet_uninstall_string))
        .and_then(|(exe, _)| exe.parent().map(Path::to_path_buf))
        .or_else(|| {
            parse_display_icon_path(&entry.display_icon)
                .and_then(|exe| exe.parent().map(Path::to_path_buf))
        })
        .or_else(|| parse_install_location(&entry.install_location))
}

#[cfg(windows)]
fn powershell_path() -> Result<PathBuf> {
    Ok(
        PathBuf::from(std::env::var_os("SystemRoot").ok_or("Missing SystemRoot")?)
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    )
}

#[cfg(windows)]
fn query_uninstall_entry(reg_path: &str) -> Result<Option<UninstallEntry>> {
    use std::os::windows::process::CommandExt;
    let script = r#"
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $p = Get-ItemProperty -LiteralPath $env:GSM_HANDOFF_REG_PATH -ErrorAction SilentlyContinue
        if (-not $p) { exit 0 }
        @{
            displayVersion = [string]$p.DisplayVersion
            displayIcon = [string]$p.DisplayIcon
            uninstallString = [string]$p.UninstallString
            quietUninstallString = [string]$p.QuietUninstallString
            installLocation = [string]$p.InstallLocation
            publisher = [string]$p.Publisher
            mainBinaryName = [string]$p.MainBinaryName
        } | ConvertTo-Json -Compress"#;
    let output = std::process::Command::new(powershell_path()?)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("GSM_HANDOFF_REG_PATH", reg_path)
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()?;
    if !output.status.success() {
        return Err(format!("Could not read uninstall registry entry {reg_path}.").into());
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() {
        return Ok(None);
    }
    let entry: UninstallEntry = serde_json::from_str(&text)?;
    Ok(Some(entry))
}

#[cfg(windows)]
fn delete_hkcu_registry_key(reg_path: &str) -> Result<()> {
    use std::os::windows::process::CommandExt;
    if !reg_path.starts_with(r"HKCU:\") {
        return Ok(());
    }
    let script = r#"
        if (Test-Path -LiteralPath $env:GSM_HANDOFF_REG_PATH) {
            Remove-Item -LiteralPath $env:GSM_HANDOFF_REG_PATH -Recurse -Force -ErrorAction SilentlyContinue
        }
        exit 0"#;
    let _ = std::process::Command::new(powershell_path()?)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("GSM_HANDOFF_REG_PATH", reg_path)
        .creation_flags(0x08000000)
        .status()?;
    Ok(())
}

#[cfg(windows)]
fn run_elevated_uninstaller(uninstaller: &Path, raw_args: &str) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let script = r#"
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        try {
            $proc = Start-Process -FilePath $env:GSM_HANDOFF_UNINSTALLER `
                -ArgumentList $env:GSM_HANDOFF_UNINSTALL_ARGS `
                -Verb RunAs -Wait -PassThru -WindowStyle Hidden
            exit $proc.ExitCode
        } catch [System.ComponentModel.Win32Exception] {
            if ($_.Exception.NativeErrorCode -eq 1223) {
                Write-Output 'Administrator permission was canceled.'
                exit 1223
            }
            Write-Output $_.Exception.Message
            exit 1
        } catch {
            Write-Output $_.Exception.Message
            exit 1
        }"#;
    let output = std::process::Command::new(powershell_path()?)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("GSM_HANDOFF_UNINSTALLER", uninstaller)
        .env("GSM_HANDOFF_UNINSTALL_ARGS", raw_args)
        .creation_flags(0x08000000)
        .output()?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if detail.is_empty() {
            return Err(
                "Administrator permission is required to remove the system-wide Electron installation."
                    .into(),
            );
        }
        return Err(detail.into());
    }
    Ok(())
}

#[cfg(windows)]
fn remove_electron_registration(install: &Path, reg_path: &str, is_hklm: bool) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let Some(entry) = query_uninstall_entry(reg_path)? else {
        return Ok(());
    };
    let electron_exe = parse_display_icon_path(&entry.display_icon);

    if let Some(dir) = entry_install_dir(&entry) {
        check_removal_data(&dir)?;
        if dirs_overlap(install, &dir) {
            return Err(
                "Refusing to remove Electron because its folder overlaps the new installation."
                    .into(),
            );
        }
    }

    if let Some(exe) = &electron_exe {
        if exe.is_file() {
            wait_for_process_exit(
                exe,
                "Close the old GameSentenceMiner (Electron) app to finish removing it.",
            )?;
        }
    }

    let (uninstaller, args) = match check_electron_uninstaller(&entry) {
        Ok(command) => command,
        Err(_) if !is_hklm && electron_exe.as_ref().is_none_or(|exe| !exe.exists()) => {
            delete_hkcu_registry_key(reg_path)?;
            return Ok(());
        }
        Err(err) => return Err(err),
    };

    // Never pass `_?=` to electron-builder's uninstaller: its silent running-process
    // check matches any executable inside `$INSTDIR` and would terminate itself.
    let mode_arg = electron_uninstall_mode_arg(is_hklm, &args);
    if is_hklm {
        run_elevated_uninstaller(&uninstaller, &format!("{mode_arg} /S"))?;
    } else {
        let status = std::process::Command::new(&uninstaller)
            .args([mode_arg, "/S"])
            .creation_flags(0x08000000)
            .status()?;
        if !status.success() {
            return Err(format!(
                "Electron's uninstaller failed with exit code {}.",
                status.code().unwrap_or(-1)
            )
            .into());
        }
    }

    // Without `_?=`, NSIS copies the uninstaller into %TEMP% and runs it asynchronously.
    // Wait until its Uninstall registry key (deleted at the end of Section Uninstall)
    // and executable are both gone before returning to Tauri's NSIS post-install hook.
    for _ in 0..240 {
        let still_registered = query_uninstall_entry(reg_path)?.is_some();
        let exe_still_exists = electron_exe.as_ref().is_some_and(|exe| exe.exists());
        if !still_registered && !exe_still_exists {
            std::thread::sleep(std::time::Duration::from_millis(300));
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }

    Err("Timed out waiting for the old Electron uninstaller to finish.".into())
}

#[cfg(windows)]
fn run_remove_electron(install: &str) -> Result<()> {
    let install = fs::canonicalize(install)?;
    let mut errors = Vec::new();
    for (reg_path, is_hklm) in ELECTRON_UNINSTALL_PATHS {
        if let Err(err) = remove_electron_registration(&install, reg_path, is_hklm) {
            errors.push(err.to_string());
        }
    }
    if !errors.is_empty() {
        return Err(errors.join(" ").into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn run_remove_electron(_install: &str) -> Result<()> {
    Ok(())
}

#[cfg(any(windows, test))]
fn verify_legacy_beta_removed(beta_exe: &Path) -> Result<()> {
    if beta_exe.try_exists()? {
        return Err(beta_exe.display().to_string().into());
    }
    Ok(())
}

#[cfg(windows)]
fn run_remove_legacy_beta(install: &str) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let install = fs::canonicalize(install)?;
    let Some(entry) = query_uninstall_entry(LEGACY_BETA_UNINSTALL_PATH)? else {
        return Ok(());
    };
    if !is_legacy_gsm_beta(&entry) {
        return Ok(());
    }
    let (registered, _) = parse_uninstaller_command(&entry.uninstall_string)
        .or_else(|| parse_uninstaller_command(&entry.quiet_uninstall_string))
        .ok_or(LEGACY_BETA_UNINSTALL_PATH)?;
    let beta_dir =
        parse_install_location(&entry.install_location).ok_or(LEGACY_BETA_UNINSTALL_PATH)?;
    let uninstaller = beta_dir.join("uninstall.exe");
    if normalize_dir_for_compare(&registered) != normalize_dir_for_compare(&uninstaller) {
        return Err(LEGACY_BETA_UNINSTALL_PATH.into());
    }
    check_removal_data(&beta_dir)?;
    if dirs_overlap(&install, &beta_dir) {
        return Err(
            "Refusing to remove the previous GSM beta because its folder overlaps the new installation."
                .into(),
        );
    }
    let beta_exe = beta_dir.join("gsm-desktop.exe");
    if beta_exe.is_file() {
        wait_for_process_exit(&beta_exe, "Close the previous GSM app to finish cleanup.")?;
    }
    if uninstaller.is_file() {
        // Tauri's own NSIS uninstaller only checks `$INSTDIR\gsm-desktop.exe` (not itself),
        // so `_?=` runs synchronously and safely cleans up files, shortcuts, and `Uninstall\GSM`.
        let status = std::process::Command::new(&uninstaller)
            .raw_arg(format!("/S _?={}", beta_dir.display()))
            .creation_flags(0x08000000)
            .status()?;
        if !status.success() {
            return Err(format!(
                "Previous GSM beta uninstaller exited with code {}.",
                status.code().unwrap_or(-1)
            )
            .into());
        }
        verify_legacy_beta_removed(&beta_exe)?;
        // Wait briefly for Windows/antivirus to release the uninstaller image, then
        // delete only `uninstall.exe` and the empty beta directory.
        for _ in 0..10 {
            if !uninstaller.exists() || fs::remove_file(&uninstaller).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let _ = fs::remove_dir(&beta_dir);
    } else {
        verify_legacy_beta_removed(&beta_exe)?;
        delete_hkcu_registry_key(LEGACY_BETA_UNINSTALL_PATH)?;
    }
    delete_hkcu_registry_key(LEGACY_BETA_MANU_PATH)?;
    Ok(())
}

#[cfg(not(windows))]
fn run_remove_legacy_beta(_install: &str) -> Result<()> {
    Ok(())
}

fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("prepare") => {
            let [_, from, to, install, electron] = args.as_slice() else {
                return Err("Expected prepare <from> <to> <install> <electron>".into());
            };
            run_prepare(from, to, install, electron)
        }
        Some("check-legacy-beta") => {
            let [_, install, beta_exe] = args.as_slice() else {
                return Err("Expected check-legacy-beta <install> <beta_exe>".into());
            };
            run_check_legacy_beta(install, beta_exe)
        }
        Some("remove-electron") => {
            let [_, install] = args.as_slice() else {
                return Err("Expected remove-electron <install>".into());
            };
            run_remove_electron(install)
        }
        Some("remove-legacy-beta") => {
            let [_, install] = args.as_slice() else {
                return Err("Expected remove-legacy-beta <install>".into());
            };
            run_remove_legacy_beta(install)
        }
        _ => {
            let [from, to, install, electron] = args.as_slice() else {
                return Err("Expected versions and application locations".into());
            };
            run_prepare(from, to, install, electron)
        }
    }
}

fn main() -> std::process::ExitCode {
    if let Err(error) = run() {
        #[cfg(windows)]
        {
            use std::io::Write;
            // NSIS nsExec detects UTF-16LE. Plain UTF-8 is interpreted as the
            // Windows ANSI code page and garbles non-ASCII profile paths.
            let diagnostic: Vec<u8> = format!("\u{feff}{error}")
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
            let _ = std::io::stdout().write_all(&diagnostic);
        }
        #[cfg(not(windows))]
        eprintln!("{error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(windows)]
fn wait_for_process_exit(executable: &Path, error_message: &str) -> Result<()> {
    use std::os::windows::process::CommandExt;
    // Inspect the process image. Explorer and antivirus can also hold this file open.
    let script = r#"
        $name = [IO.Path]::GetFileNameWithoutExtension($env:GSM_HANDOFF_PROCESS)
        for ($i = 0; $i -lt 20; $i++) {
            $running = Get-Process -Name $name -ErrorAction SilentlyContinue |
                Where-Object { $_.Path -eq $env:GSM_HANDOFF_PROCESS }
            if (!$running) { exit 0 }
            Start-Sleep -Milliseconds 500
        }
        exit 1"#;
    let status = std::process::Command::new(powershell_path()?)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("GSM_HANDOFF_PROCESS", executable)
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .status()?;
    if !status.success() {
        return Err(error_message.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn prepare_installed(pointer: &Path, default: &Path) -> Result<PathBuf> {
        let ocr = pointer.with_file_name("owocr_config_gsm.ini");
        prepare(pointer, default, &ocr, None, "1", "2")
    }

    #[test]
    fn default_install_without_a_database_or_pointer_is_supported() {
        let root = tempfile::tempdir().unwrap();
        let pointer = root.path().join("bootstrap/data_dir.json");
        let default = root.path().join("roaming/GameSentenceMiner");
        fs::create_dir_all(default.join("electron")).unwrap();
        fs::write(default.join("electron/config.json"), b"{}").unwrap();
        let saved = prepare_installed(&pointer, &default).unwrap();
        assert_eq!(fs::read(saved.join("electron/config.json")).unwrap(), b"{}");
        assert!(!saved.join("gsm.db").exists());
        assert!(!default.join("gsm.db").exists());
        assert!(!pointer.exists());
    }

    #[test]
    fn unreadable_saved_location_cannot_fall_back_to_an_unrelated_database() {
        let root = tempfile::tempdir().unwrap();
        let pointer = root.path().join("data_dir.json");
        fs::write(&pointer, b"damaged").unwrap();
        let default = root.path().join("roaming");
        assert!(prepare_installed(&pointer, &default).is_err());
        assert!(!default.exists());
    }

    #[test]
    fn preserves_wal_settings_and_both_generations_of_location() {
        let temp = tempfile::tempdir().unwrap();
        let default = temp.path().join("default");
        let active = temp.path().join("ゲーム data");
        let pointer = temp.path().join("bootstrap/data_dir.json");
        fs::create_dir_all(&active).unwrap();
        fs::create_dir_all(&default).unwrap();
        let legacy = default.join("data_dir.json");
        fs::write(&legacy, json!({"dataDir":active}).to_string()).unwrap();
        fs::write(active.join("config.json"), b"original").unwrap();
        let db = Connection::open(default.join("gsm.db")).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL; CREATE TABLE marker(n); INSERT INTO marker VALUES(42)",
        )
        .unwrap();
        let saved = prepare_installed(&pointer, &default).unwrap();
        assert!(!pointer.exists());
        assert_eq!(
            fs::read(saved.join("legacy/data_dir.json")).unwrap(),
            fs::read(legacy).unwrap()
        );
        let copy = Connection::open(saved.join("legacy-gsm.db")).unwrap();
        assert_eq!(
            copy.query_row("SELECT n FROM marker", [], |r| r.get::<_, i32>(0))
                .unwrap(),
            42
        );
        fs::write(active.join("config.json"), b"later").unwrap();
        gsm_settings::write_atomic(&pointer, &json!({"version":2,"dataDir":active})).unwrap();
        let retry = prepare_installed(&pointer, &default).unwrap();
        assert_ne!(saved, retry);
        assert_eq!(fs::read(saved.join("config.json")).unwrap(), b"original");
        assert_eq!(fs::read(retry.join("config.json")).unwrap(), b"later");
        assert!(retry.join("bootstrap/data_dir.json").is_file());
    }

    #[test]
    fn corrupt_database_never_publishes_a_partial_snapshot() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("gsm.db"), b"damaged").unwrap();
        assert!(prepare_installed(&root.path().join("pointer.json"), root.path()).is_err());
        assert_eq!(
            fs::read_dir(root.path().join("backup/electron-handoff"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn keeps_global_ocr_and_an_inherited_profile_in_separate_backups() {
        let root = tempfile::tempdir().unwrap();
        let pointer = root.path().join("pointer.json");
        let default = root.path().join("installed");
        let profile = root.path().join("日本語 profile");
        let ocr = root.path().join("owocr_config_gsm.ini");
        fs::create_dir_all(&default).unwrap();
        fs::create_dir_all(profile.join("electron")).unwrap();
        fs::write(&ocr, "global").unwrap();
        fs::write(default.join("owocr_config_gsm.ini"), "local").unwrap();
        fs::write(profile.join("owocr_config_gsm.ini"), "profile").unwrap();
        fs::write(profile.join("electron/config.json"), "{}").unwrap();
        let db = Connection::open(profile.join("gsm.db")).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL; CREATE TABLE marker(n); INSERT INTO marker VALUES(1)",
        )
        .unwrap();

        let saved = prepare(&pointer, &default, &ocr, Some(&profile), "1", "2").unwrap();
        assert_eq!(
            fs::read(saved.join("global/owocr_config_gsm.ini")).unwrap(),
            b"global"
        );
        assert_eq!(
            fs::read(saved.join("owocr_config_gsm.ini")).unwrap(),
            b"local"
        );
        assert_eq!(
            gsm_settings::read_object(&saved.join("snapshot.json")).unwrap()["globalOwocrConfig"],
            json!(ocr)
        );
        assert!(!saved.join("gsm.db").exists());
        let other = fs::read_dir(profile.join("backup/electron-handoff"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let metadata = gsm_settings::read_object(&other.join("snapshot.json")).unwrap();
        assert_eq!(metadata["dataDir"], json!(profile));
        assert_eq!(metadata["profile"], true);
        assert!(!other.join("global").exists());
        assert_eq!(
            fs::read(other.join("owocr_config_gsm.ini")).unwrap(),
            b"profile"
        );
        assert_eq!(fs::read(other.join("electron/config.json")).unwrap(), b"{}");
        let copy = Connection::open(other.join("gsm.db")).unwrap();
        assert_eq!(
            copy.query_row("SELECT n FROM marker", [], |row| row.get::<_, i32>(0))
                .unwrap(),
            1
        );
        assert!(!pointer.exists());
    }

    #[test]
    fn rejects_a_damaged_profile_and_deduplicates_the_installed_folder() {
        let root = tempfile::tempdir().unwrap();
        let pointer = root.path().join("pointer.json");
        let default = root.path().join("installed");
        let profile = root.path().join("profile");
        let ocr = root.path().join("owocr_config_gsm.ini");
        fs::create_dir_all(&profile).unwrap();
        fs::write(profile.join("gsm.db"), "damaged").unwrap();
        assert!(prepare(&pointer, &default, &ocr, Some(&profile), "1", "2").is_err());
        for dir in [&default, &profile] {
            assert_eq!(
                fs::read_dir(dir.join("backup/electron-handoff"))
                    .unwrap()
                    .count(),
                0
            );
        }
        prepare(&pointer, &default, &ocr, Some(&default), "1", "2").unwrap();
        assert_eq!(
            fs::read_dir(default.join("backup/electron-handoff"))
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn refuses_removal_that_could_also_remove_a_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("electron");
        let data = root.path().join("data");
        let profile = old.join("profile");
        assert!(check_retired_dir(&old, &data, None).is_ok());
        assert!(check_retired_dir(&old, root.path(), None).is_ok());
        assert!(check_retired_dir(&old, &profile, None).is_err());
        assert!(check_retired_dir(&old, &data, Some(&profile)).is_err());
        assert!(check_retired_dir(&old, &old, None).is_err());
    }

    #[test]
    fn rejects_unusable_uninstallers_before_installation() {
        let mut entry = UninstallEntry::default();
        assert!(check_electron_uninstaller(&entry).is_err());
        entry.uninstall_string = r"C:\Missing\Uninstall GameSentenceMiner.exe /S".into();
        assert!(check_electron_uninstaller(&entry).is_err());
        assert!(!ends_with_exe("日本語"));
    }

    #[test]
    fn parses_quoted_and_unquoted_uninstaller_commands() {
        let (exe, args) = parse_uninstaller_command(
            r#""C:\Users\ゲーム\AppData\Local\Programs\gamesentenceminer\Uninstall GameSentenceMiner.exe" /currentuser"#,
        )
        .unwrap();
        assert_eq!(
            exe,
            PathBuf::from(
                r"C:\Users\ゲーム\AppData\Local\Programs\gamesentenceminer\Uninstall GameSentenceMiner.exe"
            )
        );
        assert_eq!(args, vec!["/currentuser"]);

        let (exe, args) = parse_uninstaller_command(
            r"C:\Program Files\GameSentenceMiner\Uninstall GameSentenceMiner.exe /allusers /S",
        )
        .unwrap();
        assert_eq!(
            exe,
            PathBuf::from(r"C:\Program Files\GameSentenceMiner\Uninstall GameSentenceMiner.exe")
        );
        assert_eq!(args, vec!["/allusers", "/S"]);

        let (exe, args) =
            parse_uninstaller_command(r#""C:\Users\Alice\AppData\Local\GSM\uninstall.exe""#)
                .unwrap();
        assert_eq!(
            exe,
            PathBuf::from(r"C:\Users\Alice\AppData\Local\GSM\uninstall.exe")
        );
        assert!(args.is_empty());

        assert!(parse_uninstaller_command("").is_none());
        assert!(parse_uninstaller_command("relative\\uninstall.exe").is_none());
        assert!(parse_uninstaller_command(r"C:\Windows\System32\msiexec /x {123}").is_none());
    }

    #[test]
    fn parses_display_icon_paths() {
        assert_eq!(
            parse_display_icon_path(
                r"C:\Users\Alice\AppData\Local\Programs\gamesentenceminer\GameSentenceMiner.exe,0"
            ),
            Some(PathBuf::from(
                r"C:\Users\Alice\AppData\Local\Programs\gamesentenceminer\GameSentenceMiner.exe"
            ))
        );
        assert_eq!(
            parse_display_icon_path(
                r#""C:\Program Files\GameSentenceMiner\GameSentenceMiner.exe",-1"#
            ),
            Some(PathBuf::from(
                r"C:\Program Files\GameSentenceMiner\GameSentenceMiner.exe"
            ))
        );
        assert!(parse_display_icon_path("").is_none());
    }

    #[test]
    fn detects_overlapping_install_directories() {
        assert!(dirs_overlap(
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner"),
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner\sub")
        ));
        assert!(dirs_overlap(
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner\"),
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner")
        ));
        assert!(!dirs_overlap(
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner"),
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner2")
        ));
        assert!(!dirs_overlap(
            Path::new(r"C:\Users\Alice\AppData\Local\GameSentenceMiner"),
            Path::new(r"C:\Users\Alice\AppData\Local\Programs\gamesentenceminer")
        ));
    }

    #[test]
    fn refuses_to_report_beta_cleanup_while_the_executable_remains() {
        let root = tempfile::tempdir().unwrap();
        let exe = root.path().join("gsm-desktop.exe");
        assert!(verify_legacy_beta_removed(&exe).is_ok());
        fs::write(&exe, "fixture").unwrap();
        assert!(verify_legacy_beta_removed(&exe).is_err());
        assert_eq!(fs::read(&exe).unwrap(), b"fixture");
    }

    #[test]
    fn identifies_only_beangate_gsm_desktop_legacy_beta() {
        let valid = UninstallEntry {
            publisher: "Beangate".into(),
            main_binary_name: "gsm-desktop.exe".into(),
            ..Default::default()
        };
        assert!(is_legacy_gsm_beta(&valid));

        let unrelated = UninstallEntry {
            publisher: "Other Vendor".into(),
            main_binary_name: "gsm.exe".into(),
            ..Default::default()
        };
        assert!(!is_legacy_gsm_beta(&unrelated));
    }

    #[test]
    fn picks_expected_electron_uninstall_mode() {
        assert_eq!(electron_uninstall_mode_arg(false, &[]), "/currentuser");
        assert_eq!(electron_uninstall_mode_arg(true, &[]), "/allusers");
        assert_eq!(
            electron_uninstall_mode_arg(false, &["/allusers".into()]),
            "/allusers"
        );
    }
}
