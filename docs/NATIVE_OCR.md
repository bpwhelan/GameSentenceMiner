# Native OCR tab

The Tauri desktop runs the OCR tab in Rust, including advanced configurations.
The existing tab, saved settings, text feed, preview boxes, start/stop buttons,
and keyboard shortcuts control that worker. On macOS and Linux, portable
OneOCR loads prepared models into ONNX Runtime from Rust.

## Ownership and lifecycle

- `src-tauri/src/ocr.rs` owns a dedicated blocking worker in Tauri managed state.
  OCR models, capture, pixel processing and inference stay on that thread.
  Commands update a bounded mailbox and return; they never run inference on the
  event loop. The mailbox retains at most one manual request and one candidate
  frame awaiting stable text. Inference does not create an unbounded task queue.
- Generation and session identifiers invalidate results after stop, pause,
  reconfiguration, or a newer manual request. A one-second context heartbeat
  renews a four-second lease; losing the service releases capture and cancels
  selection. Native inference already inside a DLL cannot be forcibly aborted,
  but its obsolete result is discarded. Stop acknowledges worker cleanup; a
  30-second timeout reports failure instead of claiming the worker stopped.
- On Windows, OCR and the reading overlay can request GPU grayscale from
  Windows Graphics Capture (WGC) with either replay backend. For standalone
  WGC, the desktop renders the requested region to an R8_UINT texture and
  reads back one byte per pixel. This also works with native replay selected
  and the buffer stopped. An active D3D11 recorder for the same game can
  supply the grayscale frame directly from its existing texture. Both paths
  use the same shader. If GPU conversion fails, the session falls back to
  CPU conversion. An OBS screenshot already arrives as encoded color data,
  so GSM converts it after decoding. See the
  [capture and preprocessing measurements](benchmarks/ocr-gray8-2026-12-07.md).
- The desktop capture library in `native/gsm-capture` serves both OCR consumers,
  preview images, source-picker thumbnails and the native screen picker.
  Its process-wide weak registry shares one WGC session per window or monitor.
  The session keeps the latest GPU frame and one decoded readback. Reuse
  requires the same frame sequence, region, pixel format, luma formula and
  alpha handling. Color and grayscale requests cannot reuse each other's data.
  D3D context access is serialized. Each consumer registers its cadence; the
  fastest active consumer determines capture pacing. Stopping one consumer
  leaves the others alive; the final consumer releases capture. Closed targets,
  changed geometry and capture errors cannot return a stale cached image.
  The one-shot screen picker calls the same library's `desktop_snapshot` API:
  one GDI read of the virtual desktop, without creating streaming sessions or
  stitching separate monitor images. Snapshot resources are released immediately.
  On Linux, X11 and XWayland game windows use on-demand XComposite readback
  with a reusable MIT-SHM buffer on compatible local displays.
  For an OBS PipeWire window source, the overlay can use the single visible
  game window owned by a text hook attached to that scene. Pure Wayland games
  and ambiguous targets use the OBS source. Selecting OBS explicitly also
  uses that source. Linux OBS OCR requests use quality-95 JPEG.
  Overlay Settings → Capture & OCR → Capture source → Overlay OCR capture scale sets the input resolution
  from 25% to 100% (default 75%). Desktop backgrounds retain their resolution.
  The scan log identifies the backend and reports frame, resize and OCR times.
- The same library owns authenticated OBS v5 connections and screenshot
  acquisition for scenes without a window target. Connections are shared by
  endpoint/credentials and decoded frames are reused briefly for the same
  source. Window capture never goes through OBS screenshot encoding. Python
  provides scene identity only. This does not move the separate Python mining
  and recording screenshot workflows into Rust.
- The OCR worker sleeps between scans and while paused or unavailable; slow
  inference never causes catch-up bursts. Priority applies to the worker
  thread, not the whole Tauri process.
- **OCR → Image & output → Image & quality → Preprocess Images** defaults to on for new and existing
  profiles. It replaces the old preprocessing dropdown. Turning it off passes
  the original colors to each engine. Engines still perform their own required
  conversions, such as grayscale inside the ScreenAI worker. The setting
  affects only OCR inputs. Saved screenshots and recordings keep their colors.
  With the setting on, GSM uses the following
  [tested defaults](benchmarks/ocr-gray8-2026-12-07.md) for each pass.

  | OCR engine | Image sent to the engine |
  |---|---|
  | ScreenAI, Google Lens, VOCR, VOCR + Lens | BT.601 grayscale |
  | OneOCR | Standard grayscale |
  | MeikiOCR | Standard grayscale with sharpening |
  | MIDA + VOCR, Bing, standalone detectors and other engines | Original colors |

  If both passes use the same grayscale conversion, GSM can request a
  one-channel frame from native capture. OneOCR and MeikiOCR can share this
  frame because only MeikiOCR's copy needs sharpening. If either pass needs
  color or the conversions differ, GSM keeps the original pixels and prepares
  each pass separately. The remote reader always retains a color display copy.
- The reading overlay uses the same setting and engine defaults. Windows
  capture can provide Gray8 directly. Other local and OBS sources convert
  from the shared frame before resizing. Area masks, focus crops, recovery
  probes and text presence checks all accept Gray8.
  MeikiOCR sharpens only the region being recognized. The area editor and
  manual desktop background always receive color images.
- `native/gsm-overlay/src/ocr.rs` handles area masking/cropping, preprocessing,
  Unicode normalization, stability, duplicate checks, source coordinates,
  language/furigana filtering, compact area packing, area priorities, black holes
  and ordered literal/regex replacements. Packed boxes and words are mapped
  back to source coordinates. Regex supports lookarounds and Python-style
  replacement groups with a bounded backtracking budget; invalid expressions
  produce an error rather than silently changing text. Two-pass OCR
  uses the configured first engine/scale, then full-resolution recognition of
  the candidate area. Unchanged settled pixels skip inference; changing pixels
  resume recognition. Text detection includes image content in its stability
  identity so changing dialogue in the same box is not permanently skipped.
- The Node adapter in `electron-src/main/services/native_ocr.ts` transports
  settings/events; keyboard observation stays in Rust. It serializes lifecycle
  changes, bounds pending text deliveries, and awaits backend acknowledgement.
  Capture/model objects stay in Rust. Preview requests return only a bounded
  JPEG thumbnail; full capture frames are not sent to Node.
- Python supplies cached OBS/window identity through `ocr.native.context` and
  accepts text through `ocr.native.result`. The latter rejects a capture from
  an obsolete scene before calling the existing text-ingress pipeline. History,
  exclusions, clipboard behavior, observation IDs and downstream mining continue
  to use that shared pipeline. Capture-preview images and OCR boxes come from
  Rust; preview requests reject obsolete scenes.
- A dedicated Rust input worker subscribes to the existing controller server.
  Chords are device-local and edge-triggered; snapshots do not fire shortcuts.
  Clipboard-image OCR uses the Windows clipboard sequence before reading an
  image, sleeps between checks, and retains at most one pending image. The
  listener sleeps when neither feature is active; clipboard input pauses with
  OCR while controller shortcuts remain usable to resume/manual-scan.

This follows Tauri's guidance to keep blocking work out of synchronous commands.
The long-lived loop uses a dedicated thread because Tokio explicitly recommends
one for persistent blocking work; finite stop and preview operations use
`spawn_blocking`. See [Tauri commands](https://v2.tauri.app/develop/calling-rust/)
and [Tokio blocking work](https://docs.rs/tokio/latest/tokio/task/fn.spawn_blocking.html).

## Optional capture priorities

Priorities are off by default for each game. To read choices while they
are visible and return to dialogue when they disappear, open the area editor.

1. Draw one green box around the dialogue and another around the choices.
2. Check **Use area priorities**. The green boxes are now numbered.
3. Leave dialogue at **Normal** and click **+** once for the choices box.
   In the desktop editor, click a green box to focus its controls. In the
   web editor, use the controls in the area list.
4. Save the layout. To give a confirmation prompt priority over both,
   draw a third green box and click **+** twice for that box.

Each scan keeps all lines at the highest priority with readable text,
in reading order. A line must fit completely inside a priority area to count.
Excluded lines, text filtered out by language or furigana rules, and lines
emptied by replacements cannot activate an area.

If a priority area overlaps another capture area, GSM skips compact packing
for that scan so the OCR engine sees the shared pixels only once.

Priorities apply to Auto OCR and Manual OCR of saved green areas. Menu OCR,
whole-window scans, one-off selections and overlay areas ignore them.
Black holes still discard the entire scan before priorities are considered.

Unchecking **Use area priorities** hides the controls and keeps the saved
levels. Importing areas preserves the game's own switch. Only an explicit
`priority_enabled: true` in the scene configuration activates filtering.
The editors store a level from 1 to 255 in each ranked green area's
`priority` field. **Normal** has level 0. Old cyan areas retain level 1
unless an explicit level overrides it. They follow the same opt-in rule.

## OCR keyboard shortcut scope

All keyboard bindings use the existing passive Rust input service, including
Ctrl/Alt/Command/Windows combinations and F1–F24. OCR never reserves these keys
with the operating system; input continues to reach the app the user is using.
Shortcuts trigger while the captured game window is shown and not minimized,
regardless of which app has focus. On Windows, DWM-cloaked windows are also
excluded. A window covered by another app remains eligible; this uses window
visibility, not pixel occlusion tracking. No foreground-window check remains.
Exact modifier matching and press/release tracking prevent Ctrl+A from also
triggering plain A and suppress repeats, including a key held during restore.
The Windows visibility checks follow
[IsWindowVisible](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-iswindowvisible)
and [DWMWA_CLOAKED](https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/ne-dwmapi-dwmwindowattribute).

Each client owns a separate keyboard allowlist and optional keyboard-feature
lease; OCR configuration/reconnection does not replace the overlay's bindings.
Stopping OCR or disconnecting releases that subscription. No additional keyboard
polling loop or capture session is created. Visibility is checked when keyboard
events arrive, without capture or periodic window enumeration on Windows. The
UI records Space explicitly and supports Command and F13–F24 combinations.

The Windows integration check uses real SendInput transitions into isolated test
windows and tests delivery to text fields, visible background/minimized/hidden
targets, plain/Shift/Ctrl F13–F24 bindings and release on stop. It also samples the
Rust desktop and input
service CPU separately: `node scripts/test-ocr-hotkeys.mjs`. It requires the
current desktop/main builds and `cargo build --manifest-path
GSM_Overlay/input_server/Cargo.toml`. This check does not claim equivalent runtime
validation on macOS/Linux or alternative keyboard layouts.
See the [visibility and passthrough measurements](benchmarks/ocr-hotkeys-visible-2026-11-11.md)
for live coverage, occupied-key exclusions, latency and CPU results.

## Native screen crop picker

`src-tauri/src/ocr_selector.rs` provides the one-shot area-select OCR window using
Win32/GDI and a frozen desktop pixel buffer. Selection, dimming, mouse capture,
Escape/right-click cancellation and cropping run in Rust. There is no webview,
HTML or JavaScript selection surface. The existing command/hotkey transport
simply opens it, and the chosen crop goes directly to the native OCR engine.

The design follows the frozen-screen approach in
[OneShotOCR](https://github.com/bpwhelan/OneShotOCR/blob/c87f413ce502e2ff2e0c1b0fb5eb41b33abefa42/src/overlay.rs).
This implementation uses a Win32 window on the OCR worker's own message loop,
with physical pixels, per-monitor DPI awareness and negative desktop origins.
A timer closes it when its request is cancelled. The native test creates a real
window, paints it, selects exact pixels, cancels, reopens and verifies stop.
Physical mixed-DPI dragging has not yet been manually verified.

Desktop acquisition is in `native/gsm-capture/src/desktop.rs`. It reads current
physical virtual-desktop bounds on each invocation, captures into a top-down
32-bit DIB, flushes GDI before CPU reads, converts BGRA to opaque RGBA and
restores/releases all GDI objects through RAII. There is no snapshot cache,
background capture timer or new capture thread. The streaming WGC registry is
unchanged. The regression check verifies changing fixture pixels, alpha,
selection/cancellation, zero added WGC sessions and stable GDI handle counts.
See the [selector latency and CPU measurements](benchmarks/ocr-selector-2026-11-12.md).

The persistent area configuration editor and its Add Area action remain Python.
They continue to save the same per-scene area files.

## Engines and compatibility

Tauri manages engine selection, controller bindings, clipboard screenshots,
area processing, regex replacements, Bing menu OCR and OBS capture in Rust.
It reports model or service failures for the selected engine.
The legacy Electron desktop retains its existing Python OCR implementation.

Local engines include ScreenAI, OneOCR, MeikiOCR and its detector, VitaOCR/VOCR
and its detector, MIDA + VOCR6-L, the MIDA detector, and Apple Live Text on macOS.
Remote OCR uses Rust HTTP clients for Google Lens, Bing, and Google Vision.
For Google Vision, enable Vision API in your Google Cloud project and save the
downloaded service account key as `~/.config/google_vision.json` or as
`google_vision.json` in your GSM data or portable profile folder.
`GOOGLE_APPLICATION_CREDENTIALS` can point to a key saved elsewhere. Saved
recognition or stability passes that referenced a retired engine use ScreenAI.

On Windows x64, Linux x64 and macOS (Intel and Apple Silicon), selecting
ScreenAI uses a bundled pure-Rust [MacPopup-based worker](../native/gsm-screenai/UPSTREAM.md)
with the existing Chrome ScreenAI models. It shares one process across capture
passes and unloads when idle. A missing worker, incompatible models, a crash or
a timeout send the current image to the original component's `PerformOCR` API
when available. GSM retries the worker after one minute. Set
`GSM_SCREENAI_BACKEND=dll` before launch to force the original path on any
platform or `GSM_SCREENAI_BACKEND=worker` to surface worker errors during testing.
See the [comparison and build instructions](benchmarks/screenai-2026-12-07.md).

Real-engine comparisons cover ScreenAI, OneOCR and live Bing on Windows.
Local socket tests cover OBS authentication and sharing. Portable OneOCR has also been exercised
with a native Linux build under Ubuntu on WSL. A physical macOS run is outstanding.
The native one-shot picker is currently Windows-specific; the saved-area
configuration editor remains Python as allowed in the rewrite scope.

### Dialogue that grows across scans

Automatic OCR compares the full recognized page with the last page it sent.
When a game adds dialogue to an existing text box or scrolls the first rows
away, GSM sends just the new passage if it can identify the boundary. The
overlay keeps the complete page for word lookups. A manual scan can still send
the whole selection again.

Leave **Text Appears Instantly** off for text that appears a character at a
time. **Remove Repeated Lines** works within one result. **Keep line breaks**
and **Remove Newlines** control formatting after the cross-scan comparison.

### Reading presets

In **OCR → Advanced → Recognition Pipeline → Reading preset**, every preset
enables two-pass automatic OCR. A local engine checks for stable text. Once it
settles, the main engine reads the detected area at full resolution.

| Reading preset | Stability pass | Main pass |
|---|---|---|
| Google Lens (default) | ScreenAI | Google Lens, online |
| Horizontal Japanese dialogue | MIDA detector | MIDA + VOCR6-L, local |
| Multilingual and vertical text | Meiki detector | ScreenAI, local |
| Wait for horizontal dialogue | MIDA detector | ScreenAI, local |

The default applies to a fresh Advanced configuration. Existing profiles open
with their saved settings. Changing either engine, disabling two-pass OCR, or
disabling the second-pass crop can produce a Custom configuration. Basic mode
has a separate online-scans switch.

Both MIDA presets use **MIDA-S 0.0.2** for horizontal lines. The first scan
downloads and verifies the 721 kB detector, including on upgrades from MIDA-L.
GSM bundles the fast VOCR6-L recognizer. For a lightweight local setup, use
**Horizontal Japanese dialogue**. For mixed scripts, vertical writing or
unreliable line breaks, try ScreenAI. See the
[checkpoint and recognizer comparison](benchmarks/ocr-mida-2026-12-07.md).

### Portable OneOCR setup

On Windows GSM uses the native OneOCR DLL. On Linux and macOS the Rust desktop
runs the ONNX models locally. Select **OneOCR** under Main OCR or in the reading
overlay. GSM looks for `config.json`, the networks and alphabets under
`~/.config/oneocr/models`. Set `ONEOCR_MODELS` before starting GSM to select
another prepared model folder. An existing portable model installation works
in place.

For a new installation, prepare the models separately from your own copy of
Snipping Tool. The upstream importer uses Python for this one-time step. The
desktop loads the detector and script classifier on first use, then loads only
the recognizers it needs. It reuses recognized lines across scans and releases
the models when the engine goes idle. [Model preparation and reference implementation](https://github.com/AuroraWright/oneocr_reimpl/tree/f3698522a341bcbe5e61394f61e8ab3ef11efbe6)

## Verification and measurements

The [measurement report](benchmarks/ocr-native-complete-2026-11-11.md) includes matching
Python/Rust real WGC scans, raw timing/CPU samples, quality checks, and actual
worker lifecycle measurements. The unchanged-image result is not an estimate
of continuous gameplay CPU or of the entire GSM process tree.

Relevant checks:

```powershell
cargo test --locked --manifest-path native/gsm-capture/Cargo.toml
cargo test --locked --manifest-path native/gsm-overlay/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml -- --test-threads=1
npm run test:ts -- electron-src/main/services/native_ocr.test.ts electron-src/main/ui/ocr.test.ts electron-src/main/ui/ocr-preview.test.ts electron-src/renderer/src/components/tabs/OCRTab.test.tsx electron-src/renderer/src/components/tabs/OCRTextFeed.test.tsx
npm run build:tauri
node scripts/benchmark-native-ocr.mjs .tmp-ocr-benchmark/full-rewrite-final
```

The benchmark uses installed local ScreenAI/OneOCR assets and network access to
Bing.
It measures a native fixture window containing Japanese text and closes it on exit.
It does not change the user's OCR profile or start OCR in their running app.
Ordinary Rust tests skip benchmarks that require local models/live capture.

After building, `node scripts/test-native-services.mjs ocr-flow` verifies the
desktop coordinator end to end on Windows with installed OneOCR assets. It
captures a Japanese test window, runs both manual and automatic OCR using saved
scene areas, and checks delivery to an isolated backend connection. It appends
two lines and then a single character. Automatic results must contain only the
new text while lookup coordinates and a manual rescan cover the whole page.
The desktop runs with Node removed from PATH and leaves the user's text history
and settings untouched. The ordinary `ocr` service smoke only checks service
availability.
