# GameNative offline reading

GSM-Lite starts a Windows game and its text hook in the same GameNative container. Each committed line goes to a shared journal in GameNative's shared media folder. GSM Remote imports it into a private SQLite database, serves a local reader, and sends pending lines to the paired GSM desktop when it is reachable. You can play before pairing or opening GSM Remote.

## Try EVE burst error R

1. Start from the working EVE_R custom game in GameNative 1.4.1. Its tested phone setup used the bionic container, Proton `proton-11.0-3-arm64ec-932`, Japanese locale with `LC_ALL=ja_JP.UTF-8`, Gamescope at 1280×720, Turnip v26.2.0 R4, Zink, WineD3D, FEXCore x86 compatibility and builtin DirectSound. Keep the game installed in its original location. Export its current config as a backup.
2. Extract `GSM-Lite.zip` into **Internal storage → Android → media → app.gamenative**. Create the `app.gamenative` folder if needed. Check that the executable is at `Android/media/app.gamenative/GSM-Lite/gsm-lite.exe`. Install the accompanying GSM Remote APK.
3. In the game's GameNative settings set **Executable** to `Z:\sdcard\Android\media\app.gamenative\GSM-Lite\gsm-lite.exe` and **Executable arguments** to `eve-r`. Use the exact `Z:\sdcard` prefix. On the tested Proton build, `Z:\storage\emulated\0` redirected guest writes into the container's private filesystem, out of reach of GSM Remote. GameNative maps the game directory to `A:\`. To switch back, set the executable to `EVE_R.exe` and clear the arguments.
4. In GSM Remote open **GameNative → Offline games → Choose folder** and grant access to the extracted folder. Choose **EVE burst error R**. Tap **Start reader** for automatic imports. Under **In-game display**, enable **Floating reader button** to open the local text feed over the game. **Tiny reading stats** shows CPH and characters using the desktop live widget’s Session or Today calculation. The package includes the desktop’s stats preferences for offline use. The paired desktop refreshes them when GSM Remote requests its game list. Offline totals use the dialogue stored on this phone. Android may ask for permission to appear on top.
5. Launch the game, reach a conversation, advance several lines, and open **Choose capture source**. On the Galaxy S24 Ultra, LunaHook’s **EmbedBGI (0:1)** produced the story dialogue on Kojirō’s route. Select the hook whose sample matches the line on screen. Advance again and use **Saved dialogue** to check the result. The launcher remembers the function and captures newly delivered lines. Returning to the dialogue picker lets you change it. The first engine is LunaHook. Textractor is available there for the next launch. The profile ignores a known concatenated block of startup UI text.
6. To reconnect, find the address and port under **Settings → Capture/OBS → Remote capture** on the desktop and enter them on GSM Remote's main screen. Open **Offline games → Link desktop game**, approve the pairing on the desktop, then choose an existing game or create one. **Sync saved dialogue** shows the pending count. Android also retries in the background. Retransmitted events retain their IDs and original capture times. The desktop recomputes the affected days and keeps independent receipts after a line is removed.

### EVE_R container presets

Open the EVE_R custom game's **Export Config** and save your current settings. The four JSON files under `configs/eve-r/` in the source checkout and GSM-Lite ZIP are for GameNative's **Import Config** on that same game. They use the Galaxy S24 Ultra settings from step 1. Check that the game's folder is mapped to `A:\` and contains `EVE_R.exe`.

| File | What GameNative launches |
| --- | --- |
| `direct.json` | EVE_R directly. Start here to check the game and its audio. |
| `gsm-lite.json` | The GSM-Lite launcher with the `eve-r` profile. Extract GSM-Lite as described above first. |
| `font-setup.json` | The optional Japanese font installer. |
| `font-undo.json` | The same installer in undo mode. |

For the font presets, build the helper and copy its folder to the phone using the instructions in `clients/gamenative/EVE-font-fix/README.md` in the source checkout. After applying or undoing the fonts, import `direct.json` or `gsm-lite.json` again to launch the game. To keep your own graphics, controls and audio settings, use the config converter described below on your own export.

### Sync over USB

With USB debugging authorized and GSM's remote capture listener running, run `adb -s SERIAL reverse tcp:7279 tcp:7279` on the desktop. Set GSM Remote's address to `127.0.0.1` and its port to `7279`. Use the configured listener port in both places if you changed it. Open **Offline games → Sync saved dialogue** to check the pending count. Recreate the forwarding rule after reconnecting the cable. Dialogue continues to accumulate on the phone while disconnected.

### OCR and the dictionary

**Install dictionary and OCR models** copies the supplied assets into private app storage and verifies each checksum. You can then tap a Japanese word in a saved line for a local JMdict lookup with Yomitan deinflection. Offline entries are available in both full-screen and floating readers.

If the hook cannot identify dialogue, choose **Screen OCR on next launch** and restart the game. Tap **Draw OCR dialogue area**, open the game full screen, and tap **Draw area**. Drag around the dialogue, move the box or adjust its corners, then tap **Save area**. **Redraw** starts a fresh rectangle. **Cancel** preserves the previous area. The selection applies to this game and updates an active OCR reader. The initial region is the bottom 42%. Use **Start screen OCR**, choose MeikiOCR, MIDA + VOCR6 or Japanese ML Kit, and grant screen capture for the GameNative window. Each changed region is sampled after it settles. The engine chooser shows the last inference time measured on your device. Stop capture using the notification or Offline games. MeikiOCR and MIDA + VOCR6 require the ARM64 native build and the model assets. ML Kit is bundled in the APK. ScreenAI is outside this build.

## Another game or container

Copy `profiles/eve-r.json` to a new filename with a unique ASCII identifier. Set its title, absolute Windows executable path, game arguments, engine and architecture (x86 or x64). Use an empty ignorePrefixes list unless you have identified unwanted startup text. Set the new identifier as the GameNative executable argument. Containers can share the same shared GSM-Lite folder and engine binaries. Each profile has its own hook preference and desktop game mapping. Use distinct identifiers for simultaneously running instances.

For a file-based setup, run `python clients/gamenative/package.py config original-export.json offline-export.json --profile eve-r` on a fresh GameNative **Export Config** file, then import the output. The converter preserves the other settings and refuses an existing output file. The EVE_R last-run performance report has a different format and records an older runtime. The game files, save data and custom Proton are user-supplied. Keep using the game's existing save-sync setup.

## Build on Windows

Use Python 3.11+, Rust with i686-pc-windows-msvc and aarch64-linux-android targets, the GSM recommended text hook installation, JDK 21+, Android SDK 37 and NDK 29.0.14206865. From the repository root run the following commands in PowerShell.

```powershell
.\clients\android\build-offline.ps1
python clients/gamenative/package.py pack --models --dictionary "$env:USERPROFILE/Downloads/JMdict_english_legacy.zip" --apk clients/android/app/build/outputs/apk/debug/app-debug.apk
```

The output goes to `build/gamenative`. Omit the optional model and dictionary arguments for a smaller hook-only package. The model pack uses the pinned small Meiki detector, both recognition graphs, MIDA v0.0.2 and VOCR6 large-fast. The package carries the hook engine notices, VOCR attribution and the source dictionary's attribution. JMdict is produced by the Electronic Dictionary Research and Development Group. [JMdict licence](https://www.edrdg.org/edrdg/licence.html)

The guest writes complete events by renaming a flushed temporary file. Android removes an event from the shared journal after committing it locally. Unsent events and previously read lines stay in GSM Remote's private storage across app restarts. Uninstalling GSM Remote removes that storage. Reinstalling the guest package should preserve the existing journal and state folders. If capture fails, inspect the hook picker, the latest profile snapshot in state, and last-error.txt in the shared folder.

## Verify on a disposable Android device

Install the debug APK and grant the shared folder once. Build and install the instrumentation APK with the Android Gradle tasks `:app:assembleDebugAndroidTest` and `:app:installDebugAndroidTest`. Start `cargo run --locked -p gsm-history --example android_offline_smoke` on the PC, run `adb -s SERIAL reverse tcp:17401 tcp:17401`, then run `adb -s SERIAL shell am instrument -e hostPort 17401 -w org.gamesentenceminer.remote.test/org.gamesentenceminer.remote.OfflineSmoke`. On a translated x86 emulator install the main APK with `--abi arm64-v8a` and pass the same ABI to `am instrument`. The fixture uses a temporary desktop database, drops the first acknowledgement after commit, and checks that the signed retry leaves one line. It also imports the dictionary and models and recognizes a Japanese image with each engine.
