# GSM Remote for Steam Deck

Share a running Gaming Mode game and its playback audio with GameSentenceMiner on your PC. The desktop handles OCR, replays, mining and dictionary lookups. Sharing uses the selected game’s Gamescope surface so the reader can freeze the game image while sharing continues.

## Install and play

If Decky is already visible under **⋯**, use your existing installation. On the Steam client that uses the new JavaScript module system, Decky 3.3.1 fails to load its menu. We tested the plugin on SteamOS 3.9.7 with [Decky 4.0.0-pre1](https://github.com/SteamDeckHomebrew/decky-loader/releases/tag/v4.0.0-pre1).

1. With [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader#installation) installed, copy `GSM-Remote-0.2.1.zip` to the Deck’s Downloads folder. In Gaming Mode press **⋯ → Decky → Settings → General** and enable **Developer Mode**. Under **Developer**, choose **Install Plugin from ZIP File** and select the ZIP.
2. Open a game. Press **⋯ → Decky → GSM Remote**. Enter the address and port shown in desktop GSM under **Settings → Capture/OBS → Remote capture**. The default port is **7279**. The plugin uses the current Steam game’s title unless you enter your own.
3. Choose **Connect and share**. On the PC, approve **Steam Deck** once. GSM switches to the game and starts Auto OCR. Close the Quick Access menu to play. The PC can use Windows native capture or OBS.
4. While sharing, press **L4 + R4** together to open the latest screenshot processed by Auto OCR in fullscreen. The highlight sits on the recognized text. Use the **D-pad** to move, **A** to look up a word, and **Y** to switch between words and individual characters. You can also tap a word directly. **X** switches between the screenshot and the fullscreen text feed. In the dictionary, **LB / RB** select an entry, **Up / Down** scroll its definitions, and **Y** adds the selected entry to desktop Anki. **B** closes the dictionary, returns from the feed to the screenshot, or takes you back to the game. Choose **Refresh** for a new screenshot. The same reader is available from **Open game reader** in the sharing controls.
5. Choose **Stop sharing** to end the stream. On the desktop, **Forget all paired devices** revokes access. Use a trusted LAN because the AV stream and lookups travel over plain TCP.

The plugin targets SteamOS Gaming Mode on an x86-64 Steam Deck. It captures the game video at up to 1280 pixels wide and 30 fps and the default audio output’s monitor at 48 kHz. SteamOS supplies FFmpeg and OpenSSL. The hardware encoder uses VA-API when available, with a software H.264 fallback. If a game is already using the Gamescope stream for Steam Game Recording and capture reports that it is busy, stop that recording and reconnect.

## Build the ZIP

On x86-64 Linux, install Node.js, Rust, a C toolchain, libclang, pkg-config and the PipeWire/SPA development headers. From this directory:

```sh
npm ci
npm run build
cargo build --manifest-path capture/Cargo.toml --locked --release --target-dir capture/target
python3 package.py capture/target/release/gsm-deck-capture
```

The installable ZIP is in `out/`. Run `python3 -m unittest discover -s tests` on Linux to check pairing, cancellation and the grip shortcut. The Linux helper reuses GSM’s Gamescope capture backend. Decky runs the plugin as the signed-in user. Its settings directory holds the saved desktop and a private P-256 pairing key. Both clients use the same signed GSM Remote v2 protocol. Steam Deck requests set `client: "steam-deck"` so the desktop keeps their scenes and text history under **Steam Deck -** followed by the game title.
