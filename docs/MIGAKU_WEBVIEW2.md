# Loading Migaku in GSM's Windows WebView2

GSM's Windows WebView2 loaded a private copy of Migaku while the extension
was disabled in Brave. The packaged Text Feed displayed its existing
**Enable Migaku Card Creator integration?** prompt. This experiment runs
only in tests. GSM startup and bundled reader selection are unchanged.

## Why copy the extension first

[LunaTranslator's folder picker](https://github.com/HIllya51/LunaTranslator/blob/7f9a76feda9679c67e60897f713ada017d214dc9/src/LunaTranslator/gui/usefulwidget.py#L1731-L1770)
starts in Chrome or Edge's extensions directory, finds the folder containing
`manifest.json` and [passes it to WebView2](https://github.com/HIllya51/LunaTranslator/blob/7f9a76feda9679c67e60897f713ada017d214dc9/src/NativeImpl/NativeUtils/webview/webview2.cpp#L556-L564).
GSM's [Windows loader](../src-tauri/src/browser_extensions.rs) already calls
the same API.

**Do not give WebView2 the browser's live folder.** In a byte-for-byte copy
of the Brave installation, loading the extension removed
`_metadata/computed_hashes.json` and `_metadata/verified_contents.json`.
The other 233 files retained their original hashes. Chromium's
[unpacked installer](https://chromium.googlesource.com/chromium/src/+/HEAD/extensions/browser/unpacked_installer.cc#305)
[deletes these reserved files](https://chromium.googlesource.com/chromium/src/+/HEAD/extensions/common/file_util.cc#705)
during loading.

The test copies the selected package into temporary storage. It omits
`_metadata` and preserves `_locales` and the manifest key. Its fresh WebView2
profile contains no Brave cookies, account data or extension settings.

## What worked

Tested on Windows with Migaku 1.32.6 (manifest 1.32.6.0) from Brave and
WebView2 160.0.4443.35 beta. Chrome and Edge installations were not tested.

- WebView2 enabled the original extension ID, started the background worker
  and opened Migaku's offscreen core host.
- Migaku injected `#MigakuShadowDom` on a sample overlay page and in the
  [packaged Text Feed](../resources/web/templates/index.html) served from
  memory at the loopback URL. This is the marker used by
  [Text Feed's detector](../texthooker/src/migaku.ts).
- Opening the extension's own menu URL rendered the login form. Card Creator
  and Settings showed the setup prompt.
- In a separate test with bundled Yomitan 26.11.25.0, both extensions'
  content scripts ran on both sample pages. Disabling Migaku and navigating
  again left Yomitan enabled and removed Migaku from the new document.

Sign-in, dictionary lookup, recording, card creation and media delivery
remain unverified. The [media delivery code](../src-tauri/src/mining/migaku_delivery.rs)
currently targets Card Creator windows owned by supported external browsers.

## Repeat the headless test

Use an installed copy you trust. Choose the version folder containing
`manifest.json` and adjust the profile and version in this PowerShell example.
The tested package needs about 1.1 GB of temporary space.

```powershell
$env:GSM_TEST_MIGAKU_DIR = Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\User Data\Default\Extensions\lkhiljgmbeecmljiogckofcalncmfnfo\1.32.6.0_0'
cargo test --locked -p gsm-desktop --bin gsm-desktop browser_extensions::migaku_probe::loads_migaku_in_isolated_webview -- --ignored --exact --nocapture --test-threads=1
```

The [test](../src-tauri/src/browser_extensions/migaku_probe.rs) uses a hidden
webview, serves pages from memory and blocks external HTTP requests. It
requires no running GSM backend and does not sign in or send input.

## If this becomes an option

Keep it opt-in and separate from dictionary selection. The
[dictionary host](../src-tauri/src/dictionary_host.rs) classifies unknown
readers as Jiten. Use the lower-level Windows loader with a dedicated
Text Feed profile, since Migaku declares content scripts for all URLs and
other GSM windows share the current overlay profile.

WebView2
[persists extensions per profile](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2profile7#addbrowserextension)
and reads from the registered folder, so keep the private copy stable until
an explicit refresh or removal. GSM would need its own way to open Migaku's
menu because WebView2 has no browser toolbar.
