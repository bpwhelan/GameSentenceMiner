# Managed OBS updates

GSM uses native capture by default on Windows and respects saved recorder choices.
To switch, turn on **Settings → Capture/OBS → Use OBS Studio for capture**.
If GSM manages and launches OBS, it downloads the portable copy on the first
switch when needed. Native capture skips OBS setup and updates. Switching
recorders keeps your games and starts a fresh replay buffer.

With OBS selected, manage updates under **Settings → Capture/OBS → OBS Studio**.
Manual updates are the default. Checking shows the available version. Updating
downloads and verifies the official architecture-specific ZIP, prepares it in a
separate directory, then closes OBS cleanly and swaps installations. The full
portable configuration and third-party plugins are preserved. Active recording
or streaming prevents an update. A previously active replay buffer is resumed.

**Automatically update OBS at startup** is independent of OBS's own updater.
It checks once per GSM launch, with no update reminders. Failures and busy OBS
instances leave the working installation available and are reported in logs and
the OBS settings panel. Custom OBS installations and remote connections are not
updated by GSM. macOS and Linux continue using their system OBS installation.

The previous binaries and configuration remain in `obs-studio.previous` beside
`obs-studio`. **Restore OBS …** swaps back to that complete installation,
including its older configuration, and disables automatic OBS updates. GSM pauses
and restores its backend and OCR clients around the OBS restart. A failed
connection/version/replay-buffer check during an update restores the old copy.
Interrupted directory swaps are recovered before the next startup installation
check. GSM waits for its OBS update to finish before quitting or relocating data.

## Choosing the release

The desktop app reads `resources/assets/obs-release-policy.json` for both
the first download and managed updates.

```json
{ "version": null }
```

`null` selects the latest stable GitHub release. To approve a fixed version for
new installs and managed updates, set `version` to an exact tag such as
`"33.0.1"`. Restart GSM after changing this policy. Managed updates never
automatically downgrade an already newer installation. The policy currently
remains unpinned so OBS 33 can be tried before choosing a baseline.

GSM verifies the official Windows x64 or ARM64 ZIP against the SHA-256 from
the OBS release. It tries the same archive on R2, the GSM GitHub asset
release, then the official OBS download. If the GitHub API is unreachable
during first installation, GSM can use the [OBS Studio 33.0.3](https://github.com/obsproject/obs-studio/releases/tag/33.0.3)
checksums bundled in [the download catalog](../native/gsm-downloads/external-assets.json).
This fallback respects a fixed version and never replaces a live update check
for an existing installation. The [OBS source](https://github.com/obsproject/obs-studio/tree/33.0.3)
and [license](https://github.com/obsproject/obs-studio/blob/33.0.3/COPYING)
are available from the OBS Project.

OBS's own **Allow OBS to Update Itself (Advanced)** option remains separate and
off by default. GSM-managed updates do not enable OBS's own update prompts.

OBS 33's bundled plugins live under `core`. GSM preserves that
required runtime, including the browser module. OBS 33 stops loading subsequent
core modules if the browser module is missing. Only the older shared CEF files
are pruned. Managed updates verify the browser and WebSocket core modules before
closing the installed OBS.

## Checks

```powershell
npm run test:desktop
npm run test:ts -- NativeReplay.test.tsx SettingsTab.test.tsx ObsUpdates.test.tsx
```
