# GSM Remote for Android

For local text hooks, offline OCR, dictionary lookup and delayed history sync, see the [GameNative setup guide](../gamenative/README.md).

GSM Remote shares a game with a GSM desktop on the same Wi-Fi network. The phone captures the picture and game audio. The desktop runs Auto OCR, buffers replays, mines cards, and serves its dictionary.

## Try it

1. On the desktop, open **Settings → Capture/OBS**. Windows can receive streams with either the native recorder or OBS. Other desktops use OBS. **Remote capture** shows the address and port. GSM listens automatically.
2. Install the Android APK on an Android 10 or newer device. Enter the desktop address and port in GSM Remote. You can also enter a game title and select **Portrait game** for a vertical game. The title is used for the OBS scene, OCR areas, and dialogue history.
3. Tap **Connect and share**. On the first connection, GSM desktop shows the phone model and its IP address. Choose **Yes** to remember this phone across restarts. Android then asks for audio permission and lets you choose an app or the whole screen. Android requires its capture picker each time sharing begins. [Android media projection](https://developer.android.com/media/grow/media-projection)
4. GSM switches to **Android -** followed by the game title and starts Auto OCR. Existing OCR, replay, and mining settings apply. You can draw a dialogue area in GSM and mine the line on the desktop as usual.
5. Tap **Open text feed** or the sharing notification. New dialogue appears at the bottom. Scroll back to read earlier lines and tap **Latest** to resume following. Tap a word to open the bundled [Hachidori dictionary popup](https://github.com/bee-san/dictionary-popup). Tap **+** on a result to mine it with the sentence and your desktop dictionary's Anki card settings. Set up Anki in Hachidori or Yomitan on the desktop first.
6. For an in-game reader, enable **Floating text feed** and allow GSM Remote to **Display over other apps** when Android opens Settings. While sharing, drag the button to move it or tap it to open the translucent feed. Use its back arrow to return to the game. Sharing a single app keeps the feed out of the captured game picture.
7. Tap **Stop sharing** or use Android’s system sharing control. GSM restores the previous scene if the remote scene is still selected. To revoke access and end any current stream, choose **Forget all paired devices** in desktop settings.

Starting a stream from any paired device ends the previous stream. You can take over again by choosing **Connect and share**. Use a trusted LAN because media, text, and lookups travel over plain TCP. The capture listener defaults to port 7279. The main GSM API uses 7275. If the phone cannot connect, confirm the address belongs to the desktop on the phone’s network and allow the capture port through the desktop’s private-network firewall.

## Build

Open this directory in Android Studio, or use the Gradle wrapper with JDK 21 and Android SDK Platform 37 installed.

```powershell
.\gradlew.bat :app:assembleDebug
```

Set the optional `gsmDebugApkDir` property in this checkout’s `local.properties` or in Gradle properties to publish a copy on each successful debug assembly. Use a directory such as `//server/share` on Windows. Gradle replaces `app-debug.apk` after the copy completes.

The APK is at `app/build/outputs/apk/debug/app-debug.apk`. On macOS or Linux, run `bash gradlew :app:assembleDebug`.

## Host integration

Each connection starts with a newline-terminated UTF-8 JSON request containing protocol version 2, an action, and the phone’s Base64 DER SubjectPublicKeyInfo P-256 public key in `publicKey`. The host returns a fresh challenge in a JSON success response. The phone signs the UTF-8 bytes of `GSM Remote v2\n{challenge}\n` followed by the exact request bytes (excluding the line terminator) using SHA256withECDSA. It sends the Base64 DER signature on its own line. The private key stays in Android Keystore. Only an explicit pairing request from an unknown device opens a desktop prompt. The host sends a final JSON line with either `ok: true` and `data`, or `ok: false` and `error`.

| Action | Additional field | Result |
| --- | --- | --- |
| `pair` | `device` | Approve a new device or acknowledge a remembered one. |
| `stream` | `game` | Request `format: "flv"` and the `portrait` flag. After the host acknowledges that format, send H.264/AAC in FLV, one tag per encoded sample. Older peers use fragmented MP4. Closing the socket ends the session. |
| `feed` | `game` | Read the latest 40 lines for the game in chronological order. |
| `lookup` | `text` | Plain definitions for earlier clients. |
| `dictionary` | `text` | Rich dictionary entries and styles for a sentence suffix, up to 200 UTF-16 units. |
| `mine` | `game, lineId, offset, reader, text, index, term, reading` | Resolve the source sentence and selected dictionary entry on the host and submit through the configured reader. |

With OBS selected, GSM uses a local Browser Source to decode and display live samples. Older clients and OBS installations without compatible browser decoders use a Media Source. On Windows, the native recorder uses FFmpeg to decode the stream directly into the OCR frame and the replay audio buffer. Both paths restore the previous game when sharing ends.

## Desktop smoke check

The `remote-capture` native smoke suite takes an Android FLV or fragmented MP4 with readable dialogue. Use an isolated `GSM_PROFILE_DIR` with replay enabled. Select Windows native capture in the profile, or configure a separate running OBS instance. Set `GSM_SMOKE_TEST=1`, `GSM_SMOKE_SUITE=remote-capture`, `GSM_REMOTE_TEST_MEDIA` to the clip path, and `GSM_TEST_RESULT` to an output JSON path, then run the built desktop executable. Approve the desktop prompt for **GSM smoke fixture**. The suite verifies that unpaired devices cannot read the feed, reconnects without a second approval, waits for Auto OCR and replay, requests the phone’s text feed, saves a replay, checks scene restoration, and revokes the fixture’s access. Set `GSM_REMOTE_TEST_TERM` to a word in the test profile’s dictionary to check lookup over the same listener.
