# Read a game in GSM

## Get a first line

1. Open your game and leave some dialogue on screen. Choose **Reader** in GSM.
   Pick a saved game, or select its running window and click **Add game**.
   You can search for a window by title or executable. **Show previews** is optional.
2. Open **Text capture** at the top of the reader if it did not open automatically.
   Choose **Read screen (OCR)** and check that the preview shows the right window.
   If it shows another game, use **Change window**.
3. Click **Select OCR area** and draw around the dialogue. GSM tests the area.
   Use **Scan once** to try another line. When the sample looks right, choose
   **Start Auto OCR** and advance the game. The new line should appear in Reader.
4. For future sessions, go to **When this game starts**, choose **Automatic OCR**
   and click **Save for this game**. You can leave this off and start capture manually.

For visual novels that expose the original text, try **Texthook** instead.
Start the engine, advance the dialogue and choose the line that matches.
Use **Agent** if you have a compatible script. Available capture methods vary
by platform. Starting or stopping capture now and choosing what starts with
the game are separate actions. A hook and automatic OCR can produce duplicate
lines if both run at once.

## Read, look up words and make cards

- Follow the lookup hint above the dialogue. **Dictionary** lets you add or
  enable dictionaries. You can revisit **Languages and dictionary** in
  **Settings → General** at any time.
- Use **Focus on reading** to hide the sidebar. Press Escape to bring it back.
  **Ctrl+F** or **⌘F** searches the dialogue. **Ctrl+K** or **⌘K** opens Find
  for saved games, actions and settings.
- Use the game name above the dialogue to switch games. **Game options** holds
  the game's profile link and activity. On Windows you can also
  [launch a saved game](GAME_LAUNCHING.md).
- To make cards, open **Card mining → Basics → Set up Anki**.
  See [Set up Anki](ANKI_SETUP.md) for note types, decks and field mappings.

## When dialogue stops

| What you see | What to try |
| --- | --- |
| Intake is paused | Choose **Resume** and advance a line. |
| A search has no matches | Clear the search to return to the full conversation. |
| Waiting for dialogue | Choose **Check text capture**. Verify the game window, then test a different line. |
| The preview shows a black window | Bring the game into view and refresh. On Windows, try the other capture mode if it is available. |
| A line is excluded | Allow that line again in the capture panel or inspect the game's exclusions in **Text filters**. |
| Old lines have no audio | History is kept for up to 1,000 lines per profile. Restored and expired lines are readable. Media actions need an active session and recording. |

## Reader behavior

The desktop reader shares GSM's text intake, corrections, mining selection,
audio replay, translation, screenshots, clip creation and statistics. Scrolling
to earlier dialogue pauses following. After a short pause without scrolling,
the next new line resumes following at the bottom.

On Windows, the selected dictionary extension scans the text directly. Its
popup appears beside the word with readings, definitions, audio and mining
controls. The reader and overlay share the browser profile.

## Native desktop

`npm start` builds and starts Tauri. Rust owns windows, webviews, capture source
enumeration, clipboard, menus, tray, notifications, shortcuts and updates.
A bundled ordinary Node runtime hosts GSM's existing service code and supervises
Python, OBS, OCR, input services and the overlay. No Electron process is launched
or shipped. Existing `electron-src` names and development-only Electron types and
test fixtures remain to avoid an unrelated source-tree rename.

On Windows, WebView2 loads Yomitan and Hachidori as actual Chromium extensions.
Chromium owns their service workers, isolated content scripts, messaging, storage
and popups. GSM does not
reimplement the extensions' Chrome APIs on Windows. The portable dictionary host
remains for WKWebView and WebKitGTK; work on those platforms is on hold until the
Windows experience is verified.

Native commands use inherited process pipes and per-window credentials. There
is no Electron service host or HTTP desktop bridge. Remote documents cannot
invoke desktop operations. Packaged apps include the native input server,
ordinary Node runtime, production dependencies, Python assets and dictionaries.

## Running and building

Install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/),
Node 22.23.1 and the repository's Python/native build dependencies.

```sh
npm ci
npm start
npm run dev
```

For an isolated profile, after building:

```sh
npm run start:tauri -- -profile /absolute/path/to/profile
```

`build:tauri` builds services, the renderer and a development native executable.
`start:tauri` launches the latest successful development build. Immutable launch
copies let another build finish while the previous executable is still running.

```sh
npm run app:prepare
npm run app:dist
```

Bundle targets are Windows x64, Linux x64, and macOS ARM64. macOS requires
14 or newer to keep separate persistent webview profiles. Linux needs WebKitGTK
4.1; overlays also depend on window-manager and capture-backend capabilities.
Build each target on its own OS.

## Existing profiles and dictionaries

GSM keeps the original Electron data. On Windows, it copies the shared Hachidori
filesystem before opening the WebView2 profile. Each extension's databases, media
and settings migrate when GSM first loads that extension. If Yomitan's ID changed
when the installation moved, GSM uses the same direct Chromium storage clone as
the browser importer and writes the library once under its active ID.

The portable import reads LevelDB and settings without opening either for writes.
Transfer preserves schemas, indexes, generated keys, deletions, typed arrays,
dates, large integers and media. The original profile is retained. Changes to the
source during export stop the transfer before publishing a usable snapshot.

Imports checkpoint committed batches for restart recovery. An existing native
dictionary database is never overwritten by an unrelated legacy transfer. Large
profiles can take time on the first lookup; progress is recorded in GSM's logs.

## Installers and updates

`native_desktop.yml` builds and verifies the desktop packages before publication.
Stable and prerelease workflows call that same pipeline. Windows produces NSIS
and portable ZIPs, Linux AppImage and DEB, and macOS DMG and app archives.
Pushes to `main` (or a manual run of **Publish desktop dev release**) publish
a GitHub prerelease tagged `vX.Y.Z-beta.N` as soon as Windows, Linux, and Apple
Silicon finish (including the Windows upgrade handoff check). Choose
**portable_only** on manual dispatch for standalone test ZIPs. The stable
workflow (`release_exe.yml`) defaults to a [signed trial](NATIVE_PACKAGING.md#run-a-signed-release-trial)
without publication. Select **publish** to release after all three platforms
and full unit checks pass. Existing portable previews have
their updater disabled and need a one-time manual install from the release
page to join the update channel.

Installed Tauri prereleases enable beta updates on first use. In GSM Settings,
enabling beta updates checks for the newest published version with a Tauri
manifest. Startup checks also follow the automatic-update preference.
Published beta and stable releases also include legacy Electron update
manifests so existing Electron users can migrate to Tauri.

Release builds require `TAURI_SIGNING_PRIVATE_KEY` in CI, matching
`plugins.updater.pubkey` in the Tauri configuration. Set
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for a password-protected key. Every preview
update carries a Tauri signature. Stable Windows releases also go through SignPath
before updater signing. CI verifies the final bytes, public key and signed version.
For Developer ID distribution, configure `APPLE_CERTIFICATE` (base64-encoded
Developer ID Application .p12), `APPLE_CERTIFICATE_PASSWORD` and
`APPLE_SIGNING_IDENTITY`. The notarization step uses `APPLE_ID`,
`APPLE_PASSWORD` (app-specific password) and `APPLE_TEAM_ID`. With these
credentials the build checks the stapled ticket and Gatekeeper assessment.
Without Apple credentials the Mac app and helpers receive ad-hoc signatures.
An ad-hoc build can trigger a Gatekeeper warning on first open.

The stable release tooling also generates Electron updater metadata. The
Windows NSIS installer can remove the registered Electron installation through
its uninstaller and honor Electron's relaunch flag. Linux AppImage replacement
is another migration candidate. Test both from an installed Electron release
before offering a migration. macOS automatic migration additionally needs a
compatible code-signing identity. Previews built without Apple credentials use
an ad-hoc app signature. See the [Windows installer handoff](ELECTRON_TO_TAURI.md)
for the proposed backup, first-launch check and rollback sequence.

## Verification

### Checking a Mac release from another OS

Run **Build and test macOS installers** (`release_mac.yml`) on the candidate
branch. It uploads an Apple silicon DMG as a workflow artifact. The smoke
job mounts the DMG, copies the app out, launches the packaged helpers and
tests the webviews, dictionary imports and overlay. Once the Apple credentials are
configured, select **Sign with Developer ID and verify Apple notarization**
to test the signed candidate before publishing. The workflow has read-only
access to repository contents.

For a hands-on pass on macOS 14 or later, drag GSM to Applications and open it
from Finder. Install FFmpeg and FFprobe for mining (Homebrew supplies both
with `brew install ffmpeg`). For OBS capture, install OBS Studio and connect
GSM to its WebSocket server using the port (normally 4455) and password shown
under **Tools → WebSocket Server Settings** in OBS. Enable the replay buffer
in the OBS output settings and choose GSM's recording folder as the output path. Allow
screen recording for OBS, add a game in Reader, and confirm that saving a replay
produces picture and audio. Relaunch the game and check the same scene. OBS
window capture uses a window ID that can change on relaunch. If the source is
blank, select the new window in its OBS properties. For native replay, use **Allow screen capture**
in Reader to grant GSM access, then save another replay. Check the overlay hotkey
while the game has focus and mine a card into Anki with both media fields.
These steps exercise permission prompts, game input and actual system audio.

### Local suites

```sh
npm run test:ts -- --maxWorkers=2
node --test desktop-runtime/tests/*.test.cjs
npm run test:native
cargo test --locked --manifest-path src-tauri/Cargo.toml
node scripts/verify-native-package.mjs
```

Native checks exercise real webviews, windows, imports and searches in both
dictionary engines, persistent dictionary reopening, downloads, Reader and repeated
overlay startup/shutdown. Legacy transfer tests generate an actual Chromium
profile using a development-only fixture, verify native import and reopening,
and assert the original source files are unchanged. Linux can run the same
checks under Xvfb with `bash scripts/test-native-linux.sh all`.

See [Agent restart](AGENT_RESTART.md) for the warning and handoff procedure after
changes are built and checked. Local Windows and Linux checks do not substitute
for executing the macOS matrix on Apple hardware.
