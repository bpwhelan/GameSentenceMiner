# Updating from Electron to Tauri

The existing Electron updater can deliver the Tauri desktop release directly. Use a stable release version greater than the latest shipping Electron version (or an Electron beta prerelease). The coordinated release workflow signs the Windows installer, calculates the Electron feed SHA-512 from the final bytes, and publishes the native signed update manifest. Published Tauri previews continue to use their own feed.

The Tauri release uses the same `GameSentenceMiner` product name and `com.beangate.gamesentenceminer` bundle identifier as Electron so upgrades replace the installed desktop rather than leaving two copies installed side by side.

## What the user sees on Windows

The release notes explain the desktop rewrite before the download so users who are not ready yet can skip the update. Electron verifies the download, stops its services, and runs NSIS. The installer asks whether to switch even when Electron requested a silent update. **No** is the default. Declining a request from Electron reopens the registered Electron application when its executable is available. A manual first install over a registered Electron installation shows the same prompt.

**Yes** creates a pre-upgrade snapshot before installing the native desktop, installs Tauri as **GameSentenceMiner**, uninstalls the old Electron application (along with its shortcuts and Add/Remove Programs registration), and refreshes the Start Menu and Desktop shortcuts to point at Tauri. There is no side-by-side "keep both" mode. The new desktop opens the existing data folder and runs the normal first-launch database and dictionary migrations. Once Tauri is installed, ordinary native updates use its signed feed.

Existing Tauri beta testers who previously installed both Electron and the earlier `GSM`-named Tauri beta have both retired installations cleaned up automatically on their next Tauri update without re-showing the migration prompt.

## Snapshot and recovery

Look in `backup/electron-handoff` under the active GSM data folder. Each completed attempt has a separate timestamped directory. Its `snapshot.json` records the versions and original paths. The installer checks each SQLite backup with SQLite's quick check and includes committed WAL pages. A failed preparation stops installation before touching Electron or writing Tauri files. A retry creates another snapshot and retains the earlier one.

The snapshot contains the existing `gsm.db`, `config.json`, `electron/config.json`, the active folder's `owocr_config_gsm.ini`, and copies of the stable and legacy directory pointers that existed. If an older relocation still needs database repair, `legacy-gsm.db` preserves the separate source database. Downloads, recordings, the original browser profile, and the legacy Python environment stay in their original locations.

If a user ever needs to roll back to Electron after switching to Tauri, exit GSM and its services, preserve a separate copy of the current database (including its WAL/SHM/journal files), settings, and pointers, restore the files from `backup/electron-handoff/<timestamp>` to their recorded locations, uninstall the Tauri version of **GameSentenceMiner**, and reinstall the desired Electron release from GitHub Releases.

## Installer regression test

The **Windows Electron migration** workflow recreates the installed Windows 2026.10.2 release on a disposable runner and checks the executable and application archive against their original SHA-256 hashes. It bundles the released Tauri preview executable and resources with the current installer hooks. The fixture serves the update over loopback and redirects only the running Electron updater's provider. The renderer invokes the same installation command as the Install button.

The workflow exercises both decisions after a real Electron download. With the default data folder, declining reopens the original Electron desktop and leaves it intact. With a relocated Unicode data folder, accepting must install the registered Tauri executable, remove the Electron binary, registration, and Start Menu folder, keep Start Menu and Desktop shortcuts pointed at Tauri, and bring Tauri's gateway and intake to ready. The tests also reject a damaged installer download, block migration for a corrupt database without touching Electron, retry with a valid game-history row, and verify the backup, preferences, and browser-profile sentinel. The Rust helper tests also cover corrupt databases, retry preservation, older relocation pointers, uninstaller command parsing, overlap checks, and legacy beta matching. The stable Windows release job repeats the installed-client exercise with its final signed installer before publication. Dictionary content and lookup behavior have dedicated transfer tests in the native desktop matrix.

## macOS and Linux

- **macOS**: Tauri packages `GameSentenceMiner.app` with the same `com.beangate.gamesentenceminer` bundle identifier as Electron, so both Squirrel.Mac auto-updates and dragging from the DMG into `/Applications` replace `GameSentenceMiner.app` in place rather than creating a second app.
- **Linux**: AppImage auto-updates replace the running AppImage file in place. The `.deb` package declares `Conflicts: gsm` and `Replaces: gsm` so beta testers who installed the earlier `gsm` package upgrade cleanly.
