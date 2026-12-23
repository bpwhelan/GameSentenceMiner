# Updating from Electron to Tauri

The Windows Electron updater can deliver the Tauri installer directly. Use a stable release version higher than the last Electron release, 2026.11.0. The coordinated stable release workflow signs the Windows installer, calculates the Electron feed SHA-512 from the final bytes, and publishes the native signed update manifest. Published Tauri previews use their own feed.

## What the user sees on Windows

The release notes explain the desktop rewrite before the download. Choosing **Install** in Electron accepts the migration. Electron verifies the download, stops its services and runs the Windows installer. Even with Electron's silent install flag, a progress window shows the current step. No second confirmation is required. A standalone installer replacing Electron still asks first and defaults to **No**.

GSM backs up the database and settings, installs Tauri as **GameSentenceMiner** for the current user, removes Electron and refreshes the shortcuts. The installer records these stages and any backup or removal errors in `%LOCALAPPDATA%\GameSentenceMiner\logs\electron-migration.log` when writable. The new desktop opens the existing data folder and runs its first-launch database and dictionary migrations. Ordinary Tauri updates use the signed native feed and skip the migration window and log.

On a machine with an existing Tauri installation, a native update also tries to remove any registered Electron installation and the earlier `GSM`-named Tauri beta. Removing a machine-wide Electron installation requires administrator permission and affects all users. The new Tauri installation is per-user. If removal fails, both versions can remain installed. Before uninstalling the older entry in **Settings > Apps > Installed apps**, check the version numbers and back up any data inside the old installation folder. A portable copy extracted from a ZIP is outside this cleanup.

## Snapshot and recovery

Look in `backup/electron-handoff` under the installed GSM data folder. Each completed attempt has a separate timestamped directory. Its `snapshot.json` records the versions and original paths. The installer checks each SQLite backup with SQLite's quick check and includes committed WAL pages. A failed preparation stops installation before removing Electron or writing Tauri files. A retry creates another snapshot and retains the earlier one.

The snapshot contains any existing `gsm.db`, `config.json`, `electron/config.json`, local `owocr_config_gsm.ini`, and stable and legacy directory pointers. It saves the standard `~/.config/owocr_config_gsm.ini` separately under `global/`. If an older relocation still needs database repair, `legacy-gsm.db` preserves the separate source database. Downloads, recordings, the original browser profile, and the legacy Python environment stay in their original locations.

When Electron passes a separate `-profile` folder through `GSM_PROFILE_DIR`, the installer also saves that profile's database, settings and OCR configuration under its own `backup/electron-handoff`. A manually launched installer cannot discover arbitrary profile folders. Back those up separately and continue using the same `-profile` argument with the new executable.

Keep data and profiles outside the application directory. The helper blocks removal if the registered installation contains the installed data folder or the inherited profile. It also checks for a usable uninstaller before migrating a registered Electron executable. If the uninstaller is missing, repair the old installation first.

If a user ever needs to roll back to Electron after switching to Tauri, exit GSM and its services, preserve a separate copy of the current database (including its WAL/SHM/journal files), settings, and pointers, restore the files from `backup/electron-handoff/<timestamp>` to their recorded locations, uninstall the Tauri version of **GameSentenceMiner**, and reinstall the desired Electron release from GitHub Releases.

## Installer regression test

The **Windows Electron migration** workflow installs Electron 2026.11.0 for the current user on disposable Windows runners and tests both manual cancellation and in-app acceptance. It also covers accepting from 2026.10.2. The fixture checks the installer, executable and application archive against pinned SHA-256 hashes. It bundles a published Tauri preview with the current installer hooks and serves the update over loopback. The renderer invokes the same installation command as the Install button. The test substitutes a local feed for GitHub, so it cannot verify public release discovery.

Declining a manual replacement leaves Electron usable. After an in-app acceptance, the fixture checks for visible progress, a log of the completed steps and no repeat consent prompt. With a relocated Unicode data folder, accepting must install the registered Tauri executable, remove the Electron binary, registration and Start Menu folder, point both shortcuts at Tauri, and bring Tauri's gateway and intake to ready. The tests also reject a damaged installer download, block migration for a corrupt database, retry with a valid game-history row, and verify the backup, preferences and browser-profile sentinel.

Before publication, the release workflow exercises the actual Windows installer against Electron 2026.11.0. Stable builds use the final signed installer with prereleases disabled and serve only `latest.yml`. Beta builds use `beta.yml`. Separate Rust tests cover the profile and OCR backups, retries, legacy directory pointers, uninstaller command parsing, overlap checks and beta matching.

## macOS and Linux

The Windows installer snapshot and installed-client tests apply only to Windows. Back up your data before switching on other platforms.

- **macOS 14 or later.** Quit GSM, open the DMG for your processor, drag `GameSentenceMiner.app` into the folder containing the current app, usually `/Applications`, and choose **Replace**. Both apps share the same name and identifier. [Squirrel.Mac requires code signing](https://www.electronjs.org/docs/latest/api/auto-updater#macos), and this upgrade has no end-to-end macOS test. Plan for a manual replacement.
- **Linux.** The Electron feed offers the new AppImage. For a manual upgrade, quit GSM, replace the previous AppImage and make the new file executable. When switching to the Debian package, remove the old standalone AppImage separately. The package declares `Conflicts: gsm` and `Replaces: gsm` for the earlier beta package.
