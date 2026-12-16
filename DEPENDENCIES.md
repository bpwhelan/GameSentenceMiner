# Dependency audit

## Summary

| Scope | Audited | Removed | Kept | Flagged for review |
| --- | ---: | ---: | ---: | ---: |
| Project packages and integrations | 413 | 15 | 398 | 6 |
| GitHub Actions and Linux runner packages | 35 | 0 | 33 | 2 |
| **Total** | **448** | **15** | **431** | **8** |

Counts cover direct declarations across the December 2026 audit pass (46 JavaScript declarations across root, `texthooker`, and isolated maintainer tool manifests; 330 Cargo declarations across 25 Rust manifests; and 22 native, vendor, Debian, and submodule inputs = 398 kept project declarations after removing 15 declarations in this pass). A package declared by two independent projects counts twice. Cargo build and development declarations count separately from runtime declarations. Versions are the resolved versions in each owning project's lockfile. Platform alternatives in one Debian dependency count once. The Rust tables group consumers that resolve the same version.

The inventory covers the root, overlay, `texthooker`, and isolated maintainer-tool JavaScript projects, the root Cargo workspace (including vendored `kimochi-capture`), the input server and its language crate, Windows audio capture, and the initialized `OneShotOCR` submodule (retained intentionally for signing another project). The standalone Python benchmark requirements under `docs/benchmarks/sbd-551/requirements.txt` and runtime CDN scripts under `resources/web/` are outside the shipped desktop application graph.

Other direct inputs include the three CMake projects, the pinned Git submodule, the Nix flake, Debian runtime requirements, native agent devkit, pinned CI runtimes, and the bundled dictionary/reader integrations (`Yomitan`, `Jiten Reader`, `OwOtan`, `Hachidori`). Platform SDK libraries come with the host toolchain. The asset catalog in [`native/gsm-downloads/assets.json`](native/gsm-downloads/assets.json) separately records hashes for icons, fonts and OCR model data.

## Manifest inventory

| Owner | Manifest and lockfile |
| --- | --- |
| Desktop JavaScript | [`package.json`](package.json) · [`package-lock.json`](package-lock.json) |
| `GSM_Overlay` | [`GSM_Overlay/package.json`](GSM_Overlay/package.json) (scripts and assets only; zero npm dependencies) |
| `texthooker` | [`texthooker/package.json`](texthooker/package.json) · [`texthooker/pnpm-lock.yaml`](texthooker/pnpm-lock.yaml) |
| Maintainer-only JS tools (on-demand) | [`scripts/engine-hooks/package.json`](scripts/engine-hooks/package.json)<br>[`scripts/icon-tools/package.json`](scripts/icon-tools/package.json) |
| Desktop Cargo workspace | [`Cargo.toml`](Cargo.toml) · [`Cargo.lock`](Cargo.lock) |
| Desktop member manifests | [`native/gsm-agent/Cargo.toml`](native/gsm-agent/Cargo.toml)<br>[`native/gsm-capture/Cargo.toml`](native/gsm-capture/Cargo.toml)<br>[`native/gsm-db/Cargo.toml`](native/gsm-db/Cargo.toml)<br>[`native/gsm-dictionary-transfer/Cargo.toml`](native/gsm-dictionary-transfer/Cargo.toml)<br>[`native/gsm-downloads/Cargo.toml`](native/gsm-downloads/Cargo.toml)<br>[`native/gsm-history/Cargo.toml`](native/gsm-history/Cargo.toml)<br>[`native/gsm-intake/Cargo.toml`](native/gsm-intake/Cargo.toml)<br>[`native/gsm-mining/Cargo.toml`](native/gsm-mining/Cargo.toml)<br>[`native/gsm-ocr-frame/Cargo.toml`](native/gsm-ocr-frame/Cargo.toml)<br>[`native/gsm-overlay/Cargo.toml`](native/gsm-overlay/Cargo.toml)<br>[`native/gsm-packages/Cargo.toml`](native/gsm-packages/Cargo.toml)<br>[`native/gsm-process/Cargo.toml`](native/gsm-process/Cargo.toml)<br>[`native/gsm-replay/Cargo.toml`](native/gsm-replay/Cargo.toml)<br>[`native/gsm-replay/vendor/kimochi-capture/Cargo.toml`](native/gsm-replay/vendor/kimochi-capture/Cargo.toml)<br>[`native/gsm-runtime/Cargo.toml`](native/gsm-runtime/Cargo.toml)<br>[`native/gsm-settings/Cargo.toml`](native/gsm-settings/Cargo.toml)<br>[`native/gsm-text-preview/Cargo.toml`](native/gsm-text-preview/Cargo.toml)<br>[`native/gsm-texthook/Cargo.toml`](native/gsm-texthook/Cargo.toml)<br>[`native/gsm-web/Cargo.toml`](native/gsm-web/Cargo.toml)<br>[`native/gsm-window-geometry/Cargo.toml`](native/gsm-window-geometry/Cargo.toml)<br>[`src-tauri/Cargo.toml`](src-tauri/Cargo.toml) |
| Input server and language workspace | [`GSM_Overlay/input_server/Cargo.toml`](GSM_Overlay/input_server/Cargo.toml) · [`GSM_Overlay/input_server/language/Cargo.toml`](GSM_Overlay/input_server/language/Cargo.toml) · [`GSM_Overlay/input_server/Cargo.lock`](GSM_Overlay/input_server/Cargo.lock) |
| Standalone Windows audio helper | [`native/windows-audio-capture/Cargo.toml`](native/windows-audio-capture/Cargo.toml) · [`native/windows-audio-capture/Cargo.lock`](native/windows-audio-capture/Cargo.lock) |
| Reference OCR utility | [`.gitmodules`](.gitmodules) · `scripts/OneShotOCR/Cargo.toml` · `scripts/OneShotOCR/Cargo.lock` (inside the pinned submodule) |
| CMake | [`native/game-background-hooks/CMakeLists.txt`](native/game-background-hooks/CMakeLists.txt)<br>[`native/windows-speech-recognition/CMakeLists.txt`](native/windows-speech-recognition/CMakeLists.txt)<br>[`native/vita-ocr/CMakeLists.txt`](native/vita-ocr/CMakeLists.txt) |
| Nix | [`texthooker/flake.nix`](texthooker/flake.nix) · [`texthooker/flake.lock`](texthooker/flake.lock) |
| Platform packages and source pins | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json)<br>[`vendor/yomitan-release.json`](vendor/yomitan-release.json)<br>[`vendor/jiten-reader-release.json`](vendor/jiten-reader-release.json)<br>[`vendor/owotan-release.json`](vendor/owotan-release.json)<br>[`native/vita-ocr/desktop-source-lock.json`](native/vita-ocr/desktop-source-lock.json)<br>[`native/vita-ocr/source-lock.json`](native/vita-ocr/source-lock.json)<br>[`GSM_Overlay/third_party/jiten-parser/manifest.json`](GSM_Overlay/third_party/jiten-parser/manifest.json) |

## Removed Dependencies

### December 2026 audit pass

| Declaration | Package and previous version | Reason |
| --- | --- | --- |
| `native/gsm-mining/Cargo.toml` | `dirs` 6.0.0 | Unused declaration; no source file in `gsm-mining` calls `dirs`. |
| `native/gsm-replay/vendor/kimochi-capture/Cargo.toml` | `objc2-app-kit` 0.3.2 (macos) | Orphaned after omitting `src/text/livetext.rs` from the vendored crate. |
| `native/gsm-replay/vendor/kimochi-capture/Cargo.toml` | `objc2-foundation` 0.3.2 (macos) | Orphaned after omitting `src/text/livetext.rs` from the vendored crate. |
| `native/gsm-replay/vendor/kimochi-capture/Cargo.toml` | `block2` 0.6.2 (macos) | Orphaned after omitting `src/text/livetext.rs` from the vendored crate. |
| `native/gsm-downloads/Cargo.toml` | `fs2` 0.4.3 | Replaced with `std::fs::File::lock()` (stabilized in Rust 1.89), removing `winapi 0.3.9` from Windows `gsm-desktop`. |
| `native/gsm-overlay/Cargo.toml` | `rand` 0.10.3 | Replaced three random ID/token lines in `engines/lens.rs` with existing `uuid::Uuid::new_v4()`. |
| `src-tauri/Cargo.toml` | `tungstenite` 0.28.0 | Replaced with the existing `tokio_tungstenite::tungstenite` re-export. |
| `src-tauri/Cargo.toml` | `rand_core` 0.6.4 (windows) | Replaced with `p256::elliptic_curve::rand_core::OsRng` for RSA key generation. |
| `src-tauri/Cargo.toml` | `tauri-plugin-clipboard-manager` 2.5.0 | Consolidated onto the direct `arboard` wrapper in [`src-tauri/src/clipboard.rs`](src-tauri/src/clipboard.rs), removing `wl-clipboard-rs` and `tree_magic_mini`. |
| `src-tauri/Cargo.toml` | `regress` 0.11.1 | Replaced with `fancy-regex` 0.17.0 in `obs/switcher.rs` and `obs/scenes.rs`. |
| `native/gsm-history/Cargo.toml` | `pcre2` 0.2.11 | Replaced bundled C PCRE2 with pure-Rust `regex` + `fancy-regex` (with Python v0 character-class sanitizer and `(*NOTEMPTY)` branch retry). |
| `native/gsm-history/Cargo.toml` | `fuzzy-regex` 0.2.0 | Replaced with pure-Rust `one_edit_literal` backed by `fancy-regex` (`\G` support). |
| `texthooker/package.json` | `eslint` 10.13.0 | Legacy `.eslintrc.cjs` was incompatible with ESLint 10 and unused in CI (`svelte-check` + `tsc` cover static checks). |
| `texthooker/package.json` | `eslint-config-prettier` 10.1.8 | Retired alongside broken ESLint 10 configuration and deleted `texthooker/.eslintrc.cjs`. |
| `texthooker/package.json` | `eslint-plugin-svelte3` 4.0.0 | Retired alongside broken ESLint 10 configuration (Svelte 3 plugin was unused on Svelte 5). |

Additional consolidations, isolations, and feature trims completed in the December 2026 pass (without removing the underlying capability):

- **Maintainer-only heavy native JS tools isolated**: Moved `frida` (`^17.16.4`) into [`scripts/engine-hooks/package.json`](scripts/engine-hooks/package.json) and `sharp` (`^0.35.5`) + `png-to-ico` (`^3.0.2`) into [`scripts/icon-tools/package.json`](scripts/icon-tools/package.json), updating [`scripts/generate_icons.js`](scripts/generate_icons.js) to load from `scripts/icon-tools/` with an install hint. Reclassified root `archiver`, `proper-lockfile`, `semver`, `ws`, and `yauzl` from `dependencies` to `devDependencies` (keeping `"dependencies": {}` for build contracts) and removed the stale `"tsc": {}` field and untracked root `pnpm-workspace.yaml`.
- **Single-version Rust alignment**: Unified `reqwest` on `0.13.5` (`rustls-no-provider` + explicit `rustls` `ring` provider, matching `tauri-plugin-updater` without pulling `aws-lc-rs`), `zip` on `9.5.1` (`deflate-flate2-zlib-rs`, dropping `zip 2`, `zip 4`, and `zopfli`; `9.4.1` in standalone `GSM_Overlay/input_server`), `base64` on `0.23.1`, `dirs` on `7.0.0`, and `web_atoms` on `0.2.6`.
- **Platform gating & feature trims**: Gated `tauri-plugin-notification` to `cfg(not(windows))` and removed unused `notification:allow-is-permission-granted` from [`src-tauri/tauri.conf.json`](src-tauri/tauri.conf.json); switched Linux `rfd` and `ashpd` from `async-std` to `tokio` (dropping `async-fs` and `async-net`); moved `gsm-packages`'s `sha2` to `[dev-dependencies]`; trimmed unused `ico`/`tiff`/`pnm`/`tga` features from `gsm-web`'s `image`, 6 unused WGC/D3D11 features from `src-tauri`'s `windows`, `Win32_System_LibraryLoader` from `gsm-overlay`'s `windows-sys`, and `process` from `GSM_Overlay/input_server`'s `tokio`.

### Earlier audit pass (preserved for history)

The prior audit removed 14 direct declarations (`chrono` from `gsm-dictionary-transfer`, `directories` from `gsm-overlay`, `ndarray` from `gsm-mining`, `serde` from `gsm-texthook`, `tungstenite` from `GSM_Overlay/input_server`, `acorn` and `@types/ws` from root `package.json`, `electron-squirrel-startup`/`concurrently`/`cross-env`/`nodemon`/`wait-on` from `GSM_Overlay/package.json`, and `@types/dom-screen-wake-lock`/`tslib` from `texthooker/package.json`), and Electron runtime dependencies were subsequently retired when the Tauri architecture became the sole desktop host.

## Kept Dependencies

Runtime includes libraries compiled into the shipped web interfaces and native binaries. Web libraries bundled by Vite are noted as bundled from `devDependencies`. Cargo sections follow each owning crate's normal, build, and test targets.

### Production and runtime

#### JavaScript

| Package | Purpose | Usage | Justification |
| --- | --- | --- | --- |
| `@mdi/js` 7.4.47 | SVG icon paths | texthooker · [`texthooker/src/stores/stores.ts`](texthooker/src/stores/stores.ts) (bundled from devDependencies) | Supplies the Material Design path data rendered by texthooker components. |
| `@xterm/addon-fit` 0.11.0 | Terminal sizing | Root · [`electron-src/renderer/src/App.tsx`](electron-src/renderer/src/App.tsx) (bundled from devDependencies) | Fits the embedded terminal grid to the available panel. |
| `@xterm/xterm` 6.0.0 | Terminal emulation | Root · [`electron-src/renderer/src/App.tsx`](electron-src/renderer/src/App.tsx) (bundled from devDependencies) | Renders the embedded terminal and interprets terminal control sequences. |
| `react` 19.2.8 | UI component runtime | Root · [`electron-src/renderer/src/App.tsx`](electron-src/renderer/src/App.tsx) (bundled from devDependencies) | Implements state, hooks and component rendering in the bundled desktop UI. |
| `react-dom` 19.2.8 | Browser rendering | Root · [`electron-src/renderer/src/main.tsx`](electron-src/renderer/src/main.tsx) (bundled from devDependencies) | Mounts the React application into its document and supports portals. |
| `react-markdown` 10.1.0 | Markdown rendering | Root · [`electron-src/renderer/src/components/WhatsChangedDialog.tsx`](electron-src/renderer/src/components/WhatsChangedDialog.tsx) (bundled from devDependencies) | Renders release notes as React components. |
| `rehype-sanitize` 6.0.0 | Markup sanitization | Root · [`electron-src/renderer/src/components/WhatsChangedDialog.tsx`](electron-src/renderer/src/components/WhatsChangedDialog.tsx) (bundled from devDependencies) | Applies the release-notes HTML allowlist. |
| `remark-gfm` 4.0.1 | GitHub-flavored Markdown | Root · [`electron-src/renderer/src/components/WhatsChangedDialog.tsx`](electron-src/renderer/src/components/WhatsChangedDialog.tsx) (bundled from devDependencies) | Supports the tables, task lists and related syntax used in release notes. |
| `rxjs` 7.8.2 | Reactive streams | texthooker · [`texthooker/src/util.ts`](texthooker/src/util.ts) (bundled from devDependencies) | Provides observable state and subscriptions used in the socket and store adapters. |
| `sortablejs` 1.15.7 | Drag-and-drop sorting | texthooker · [`texthooker/src/components/ReplacementSettingsList.svelte`](texthooker/src/components/ReplacementSettingsList.svelte) | Implements reordering in the replacement settings list. |
| `svelte` 5.57.2 | UI compiler and runtime | texthooker · [`texthooker/src/main.ts`](texthooker/src/main.ts) (bundled from devDependencies) | Builds the text feed's components and provides reactive stores. |

#### Rust

| Package | Purpose | Usage | Justification |
| --- | --- | --- | --- |
| `anyhow` 1.0.104 | Contextual errors | [`native/gsm-dictionary-transfer/src/lib.rs`](native/gsm-dictionary-transfer/src/lib.rs)<br>[`native/gsm-overlay/src/models.rs`](native/gsm-overlay/src/models.rs)<br>`scripts/OneShotOCR/src/ocr.rs` | Propagates errors across filesystem, model and decoder boundaries with the failing operation attached. |
| `arboard` 3.7.0 | System clipboard | [`src-tauri/src/clipboard.rs`](src-tauri/src/clipboard.rs)<br>[`src-tauri/src/ocr/inputs.rs`](src-tauri/src/ocr/inputs.rs) | Sole desktop clipboard implementation (text + RGBA images) across Windows, macOS, and Linux. |
| `arboard` 3.6.1 | System clipboard | `scripts/OneShotOCR/src/app.rs` | Reads or writes native clipboard contents in the retained OneShotOCR submodule. |
| `ashpd` 0.11.1 | Linux desktop portals | [`src-tauri/src/ocr_selector.rs`](src-tauri/src/ocr_selector.rs) (linux, `tokio`) | Implements portal screenshot/dialog protocol for the Linux desktop host on Tokio. |
| `ashpd` 0.13.13 | Linux desktop portals | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) (linux)<br>[`native/gsm-replay/vendor/kimochi-capture/src/linux_portal.rs`](native/gsm-replay/vendor/kimochi-capture/src/linux_portal.rs) (linux) | Drives GlobalShortcuts (input server) and ScreenCast (kimochi-capture) portals on Linux. |
| `async-io` 2.6.0 | Async reactor for FD polling | [`native/gsm-replay/vendor/kimochi-capture/src/audio/linux.rs`](native/gsm-replay/vendor/kimochi-capture/src/audio/linux.rs) (linux) | Drives Linux PipeWire/portal async I/O inside vendored `kimochi-capture`. |
| `base64` 0.23.1 | Base64 encoding | [`src-tauri/src/ocr.rs`](src-tauri/src/ocr.rs)<br>[`native/gsm-agent/src/core.rs`](native/gsm-agent/src/core.rs)<br>[`native/gsm-capture/src/obs.rs`](native/gsm-capture/src/obs.rs)<br>[`native/gsm-history/src/game_archive/write.rs`](native/gsm-history/src/game_archive/write.rs)<br>[`native/gsm-overlay/src/engines/remote.rs`](native/gsm-overlay/src/engines/remote.rs)<br>[`native/gsm-replay/src/session.rs`](native/gsm-replay/src/session.rs)<br>[`native/gsm-runtime/src/remote_capture.rs`](native/gsm-runtime/src/remote_capture.rs)<br>[`native/gsm-web/src/library.rs`](native/gsm-web/src/library.rs) | Converts binary media, hashes, signatures, or credentials to wire representations (unified on 0.23 across the workspace). |
| `block2` 0.6.2 | Objective-C blocks | [`native/gsm-overlay/src/engines/livetext.rs`](native/gsm-overlay/src/engines/livetext.rs) (macos) | Bridges the native completion callback used by Apple Live Text. |
| `bytemuck` 1.25.2 | Safe POD byte casts | [`native/gsm-replay/src/export.rs`](native/gsm-replay/src/export.rs) | Zero-copy PCM/frame slice conversions in the replay buffer exporter. |
| `bytes` 1.12.1 | Shared byte buffers | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) | Provides the body type passed through the HTTP gateway without copying each chunk. |
| `caseless` 0.2.2 | Unicode case folding | [`src-tauri/src/anki_group.rs`](src-tauri/src/anki_group.rs)<br>[`native/gsm-history/src/tadoku.rs`](native/gsm-history/src/tadoku.rs)<br>[`native/gsm-text-preview/src/hook_ranking/comparison.rs`](native/gsm-text-preview/src/hook_ranking/comparison.rs) | Preserves Unicode-insensitive comparisons that simple lowercasing would change. |
| `chrono` 0.4.45 | Calendar and local time | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`native/gsm-db/src/lib.rs`](native/gsm-db/src/lib.rs)<br>[`native/gsm-history/src/lib.rs`](native/gsm-history/src/lib.rs)<br>[`native/gsm-intake/src/model.rs`](native/gsm-intake/src/model.rs)<br>[`native/gsm-mining/src/text.rs`](native/gsm-mining/src/text.rs)<br>[`native/gsm-web/src/lib.rs`](native/gsm-web/src/lib.rs) | Supplies typed calendar arithmetic, parsing and local-time conversions used by scheduling or history. |
| `clap` 4.6.1 | Command-line parser | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Derives and validates the input server's command-line interface. |
| `cpal` 0.18.2 | Linux audio backends | [`src-tauri/Cargo.toml`](src-tauri/Cargo.toml) (linux) | Enables the `pulseaudio` feature for Rodio through Cargo feature unification. |
| `crc32c` 0.6.9 | Castagnoli CRC | [`native/gsm-dictionary-transfer/src/clone.rs`](native/gsm-dictionary-transfer/src/clone.rs) | Verifies the checksum format used by the dictionary storage log. |
| `csv` 1.4.0 | CSV parsing | [`native/gsm-history/src/exstatic.rs`](native/gsm-history/src/exstatic.rs) | Handles quoted and multiline fields in imported reading records. |
| `dirs` 7.0.0 | Platform directory discovery | [`src-tauri/src/main.rs`](src-tauri/src/main.rs)<br>[`native/gsm-settings/src/paths.rs`](native/gsm-settings/src/paths.rs)<br>[`native/gsm-overlay/src/models.rs`](native/gsm-overlay/src/models.rs) | Resolves home, data or cache directories across supported operating systems (unified on 7.0.0). |
| `fancy-regex` 0.17.0 | Extended regular expressions | [`src-tauri/src/obs/switcher.rs`](src-tauri/src/obs/switcher.rs)<br>[`native/gsm-history/src/sessions.rs`](native/gsm-history/src/sessions.rs)<br>[`native/gsm-history/src/sessions_fuzzy.rs`](native/gsm-history/src/sessions_fuzzy.rs)<br>[`native/gsm-text-preview/src/replacements.rs`](native/gsm-text-preview/src/replacements.rs)<br>[`native/gsm-overlay/src/ocr/replacements.rs`](native/gsm-overlay/src/ocr/replacements.rs) | Single backtracking/lookaround/backreference/`\G` engine across session cleaning, fuzzy matching, OBS window rules, and user replacements. |
| `fast_image_resize` 6.1.0 | Image resampling | [`native/gsm-capture/src/lib.rs`](native/gsm-capture/src/lib.rs) | Resizes capture frames on the OCR path using the selected filter. |
| `flate2` 1.1.11 | DEFLATE, gzip and zlib streams | [`native/gsm-db/src/backup.rs`](native/gsm-db/src/backup.rs)<br>[`native/gsm-history/src/stats.rs`](native/gsm-history/src/stats.rs)<br>[`native/gsm-mining/src/gateway/report_http.rs`](native/gsm-mining/src/gateway/report_http.rs)<br>[`native/gsm-packages/src/log_archive.rs`](native/gsm-packages/src/log_archive.rs) | Reads or produces gzip/zlib/DEFLATE streams for backups, stats, HTTP compression, and logs. |
| `form_urlencoded` 1.2.2 | Form query decoding | [`native/gsm-web/src/lib.rs`](native/gsm-web/src/lib.rs) | Parses percent escapes and repeated query parameters in report requests. |
| `futures-util` 0.3.34 | Async stream and sink adapters | [`src-tauri/src/anki_media.rs`](src-tauri/src/anki_media.rs)<br>[`native/gsm-mining/src/ai.rs`](native/gsm-mining/src/ai.rs)<br>[`native/gsm-runtime/src/lib.rs`](native/gsm-runtime/src/lib.rs)<br>[`native/gsm-replay/vendor/kimochi-capture/src/linux_portal.rs`](native/gsm-replay/vendor/kimochi-capture/src/linux_portal.rs) (linux) | Provides stream polling and sink extensions for async WebSockets, HTTP bodies, and portals. |
| `futures-util` 0.3.32 | Async stream and sink adapters | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Provides stream polling and sink extensions in the standalone input server. |
| `gilrs` 0.10.10 | Gamepad event handling | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Maps device events to the overlay server's buttons and axes. |
| `global-hotkey` 0.8.0 | Global shortcut registration | `scripts/OneShotOCR/src/app.rs` | Delivers the standalone OneShotOCR utility's activation shortcut. |
| `gsm-agent` 0.1.0 | Agent controller | [`src-tauri/src/agent.rs`](src-tauri/src/agent.rs) | Exposes the controller used to manage the external agent process. |
| `gsm-capture` 0.1.0 | Native image capture | [`src-tauri/src/ocr.rs`](src-tauri/src/ocr.rs) | Provides window and OBS image acquisition for OCR. |
| `gsm-db` 0.1.0 | SQLite schema and migration | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`native/gsm-history/src/lib.rs`](native/gsm-history/src/lib.rs) | Shares database initialization, schema, and migrations across desktop and history. |
| `gsm-dictionary-transfer` 0.1.0 | Dictionary migration | [`src-tauri/src/dictionary_host.rs`](src-tauri/src/dictionary_host.rs) | Reads and identifies existing browser dictionary stores during transfer. |
| `gsm-downloads` 0.1.0 | Verified asset downloads | [`native/gsm-overlay/src/models.rs`](native/gsm-overlay/src/models.rs)<br>[`native/gsm-packages/src/lib.rs`](native/gsm-packages/src/lib.rs) | Shares downloads, file locking (`std::fs::File::lock`), TLS provider init, and integrity checks. |
| `gsm-history` 0.1.0 | Reading history service | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`native/gsm-web/src/lib.rs`](native/gsm-web/src/lib.rs) | Provides report queries, session cleaning, and scheduled history operations. |
| `gsm-intake` 0.1.0 | Text intake and correlation | [`src-tauri/src/recycled_lines.rs`](src-tauri/src/recycled_lines.rs) | Uses the shared data model and decisions for incoming text. |
| `gsm-mining` 0.1.0 | Mining and media service | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs) | Provides the HTTP gateway, VAD, AI prompting, and mining operations. |
| `gsm-ocr-frame` 0.1.0 | Shared OCR frame type | [`native/gsm-capture/src/lib.rs`](native/gsm-capture/src/lib.rs)<br>[`native/gsm-overlay/src/ocr.rs`](native/gsm-overlay/src/ocr.rs)<br>[`native/gsm-replay/src/session.rs`](native/gsm-replay/src/session.rs) | Zero-copy RGBA/gray image frame descriptor shared by capture, replay, and OCR. |
| `gsm-overlay` 0.1.0 | OCR and overlay engines | [`src-tauri/src/ocr.rs`](src-tauri/src/ocr.rs) | Runs the native recognition and overlay-processing pipeline. |
| `gsm-packages` 0.1.0 | Package management | [`src-tauri/src/main.rs`](src-tauri/src/main.rs) | Provides asset location, installation, debug log archive, and update operations. |
| `gsm-process` 0.1.0 | Process helpers | [`src-tauri/src/main.rs`](src-tauri/src/main.rs)<br>[`native/gsm-mining/src/ffmpeg.rs`](native/gsm-mining/src/ffmpeg.rs)<br>[`native/gsm-replay/src/export.rs`](native/gsm-replay/src/export.rs) | Shares hidden-window child spawning and process termination across crates. |
| `gsm-replay` 0.1.0 | Native replay buffer | [`src-tauri/src/obs/native_replay.rs`](src-tauri/src/obs/native_replay.rs) | Captures rolling desktop/window video + audio ring buffers without OBS. |
| `gsm-runtime` 0.1.0 | Native service lifecycle | [`src-tauri/src/backend.rs`](src-tauri/src/backend.rs) | Implements process coordination and remote capture pairing/transport. |
| `gsm-settings` 0.1.0 | Profiles and settings | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`native/gsm-db/src/backup.rs`](native/gsm-db/src/backup.rs)<br>[`native/gsm-text-preview/src/lib.rs`](native/gsm-text-preview/src/lib.rs)<br>[`native/gsm-mining/src/config.rs`](native/gsm-mining/src/config.rs)<br>[`native/gsm-web/src/lib.rs`](native/gsm-web/src/lib.rs)<br>[`native/gsm-packages/src/lib.rs`](native/gsm-packages/src/lib.rs) | Shares profile paths, defaults and configuration persistence. |
| `gsm-sudachi` 0.1.0 | Japanese language service | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Exposes Sudachi tokenization, Jiten rewrite rules, and vocabulary indexing. |
| `gsm-text-preview` 0.1.0 | Text cleaning and matching | [`src-tauri/src/smoke_test.rs`](src-tauri/src/smoke_test.rs)<br>[`native/gsm-intake/src/lib.rs`](native/gsm-intake/src/lib.rs) | Shares normalization, preview and correlation behavior between callers. |
| `gsm-texthook` 0.1.0 | Text-hook controller | [`src-tauri/src/texthook.rs`](src-tauri/src/texthook.rs)<br>[`native/gsm-agent/src/lib.rs`](native/gsm-agent/src/lib.rs) | Owns lifecycle and protocol state for the desktop text-hook service. |
| `gsm-web` 0.1.0 | Report pages and APIs | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) | Supplies the report handlers mounted in the mining gateway. |
| `gsm-window-geometry` 0.1.0 | Windows geometry utilities | [`native/gsm-capture/src/wgc.rs`](native/gsm-capture/src/wgc.rs) (windows)<br>[`native/gsm-replay/src/session.rs`](native/gsm-replay/src/session.rs) (windows x64)<br>[`native/gsm-replay/vendor/kimochi-capture/src/windows.rs`](native/gsm-replay/vendor/kimochi-capture/src/windows.rs) (windows) | Shares Win32 DWM frame-bounds and DPI window geometry calculations. |
| `gtk` 0.18.2 | Linux native window toolkit | [`src-tauri/src/window_platform.rs`](src-tauri/src/window_platform.rs) (linux) | Accesses GTK window properties through the Linux desktop host. |
| `hashbrown` 0.14.5 | Hash-table storage | gsm-history · [`native/gsm-native/src/recycled_index.rs`](native/gsm-native/src/recycled_index.rs) | Backs the shared recycled-line index compiled into history. |
| `hashlink` 0.9.1 | Ordered hash map | gsm-intake · [`native/gsm-native/src/dialogue_journal.rs`](native/gsm-native/src/dialogue_journal.rs) | Maintains the dialogue journal's lookup and insertion order. |
| `http` 1.5.0 | HTTP request and status types | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) | Uses the same typed headers and status codes as the gateway stack. |
| `http-body-util` 0.1.5 | HTTP body adapters | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) | Constructs and collects the bodies consumed by Hyper. |
| `http-range-header` 0.4.2 | Byte-range parsing | [`native/gsm-mining/src/gateway/report_http.rs`](native/gsm-mining/src/gateway/report_http.rs) | Validates media ranges before serving partial content. |
| `httpdate` 1.0.3 | HTTP date formatting | [`native/gsm-mining/src/gateway/report_http.rs`](native/gsm-mining/src/gateway/report_http.rs) | Formats file timestamps for HTTP cache headers. |
| `hyper` 1.12.0 | HTTP/1 client and server | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) | Implements the gateway protocol and connection upgrades. |
| `hyper-util` 0.1.21 | Hyper runtime adapters | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) | Connects Tokio I/O to the gateway's Hyper implementation. |
| `ico` 0.6.0 | Windows icon decoding | [`src-tauri/src/windows_tray.rs`](src-tauri/src/windows_tray.rs) (windows) | Reads the images and sizes in the desktop tray icon. |
| `image` 0.25.10 | Image codecs and pixel buffers | [`src-tauri/src/ocr.rs`](src-tauri/src/ocr.rs)<br>[`native/gsm-capture/src/wgc.rs`](native/gsm-capture/src/wgc.rs)<br>[`native/gsm-web/src/yomitan_characters/portraits.rs`](native/gsm-web/src/yomitan_characters/portraits.rs)<br>[`native/gsm-overlay/src/ocr.rs`](native/gsm-overlay/src/ocr.rs)<br>`scripts/OneShotOCR/src/ocr.rs` | Uses shared image buffers and format-specific encoders/decoders (trimmed to PNG/JPEG/GIF/WebP/BMP in `gsm-web`). |
| `indexmap` 2.14.2 | Insertion-ordered maps | [`native/gsm-history/src/kanji.rs`](native/gsm-history/src/kanji.rs)<br>[`native/gsm-text-preview/src/hook_ranking.rs`](native/gsm-text-preview/src/hook_ranking.rs) | Keeps stable iteration order while supporting indexed lookups. |
| `jiff` 0.2.43 | Named time zones | [`native/gsm-web/src/lib.rs`](native/gsm-web/src/lib.rs) | Evaluates reading goals using the selected time zone and its offset transitions. |
| `jsonwebtoken` 10.4.0 | Signed JWTs | [`native/gsm-overlay/src/engines/remote.rs`](native/gsm-overlay/src/engines/remote.rs) | Signs service-account assertions for the remote OCR provider (`rust_crypto` backend). |
| `kimochi-capture` 0.1.0 | Vendored capture engine | [`native/gsm-replay/src/session.rs`](native/gsm-replay/src/session.rs) | Vendored cross-platform video/audio capture core backing `gsm-replay`. |
| `leveldb-core` 0.1.2 | LevelDB table reader | [`native/gsm-dictionary-transfer/src/clone.rs`](native/gsm-dictionary-transfer/src/clone.rs) | Reads browser dictionary table records during migration. |
| `libc` 0.2.191 | Unix platform interface | [`src-tauri/src/process_probe.rs`](src-tauri/src/process_probe.rs) (macos)<br>[`native/gsm-overlay/src/scheduling.rs`](native/gsm-overlay/src/scheduling.rs) (unix)<br>[`native/gsm-replay/src/session.rs`](native/gsm-replay/src/session.rs) (linux)<br>[`native/gsm-runtime/src/process.rs`](native/gsm-runtime/src/process.rs) (unix) | Calls OS-specific process and scheduling functions unavailable through portable Rust APIs. |
| `libloading` 0.8.9 | Dynamic library loading | [`src-tauri/src/window_platform.rs`](src-tauri/src/window_platform.rs) (linux)<br>[`native/gsm-overlay/src/models.rs`](native/gsm-overlay/src/models.rs)<br>`scripts/OneShotOCR/src/ocr/oneocr.rs` (optional) | Loads optional native recognition libraries and Linux `libgtk-layer-shell` at runtime. |
| `lzma-rust2` 0.15.8 | XZ decompression | [`native/gsm-agent/src/wine.rs`](native/gsm-agent/src/wine.rs) (optional) | Unpacks the compressed Wine agent distribution. |
| `memmap2` 0.9.10 | Memory-mapped files | [`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs) | Maps large Sudachi dictionaries for the language engine. |
| `mime_guess` 2.0.5 | File MIME inference | [`src-tauri/src/assets.rs`](src-tauri/src/assets.rs) | Chooses a response content type for local desktop assets. |
| `minijinja` 3.0.0 | HTML template engine | [`native/gsm-web/src/pages.rs`](native/gsm-web/src/pages.rs) | Renders the report templates in the native web service. |
| `multer` 3.1.0 | Multipart form parser | [`native/gsm-mining/src/gateway/file_import.rs`](native/gsm-mining/src/gateway/file_import.rs) | Streams and limits files uploaded to the import gateway. |
| `num-bigint` 0.4.8 | Arbitrary-precision integers | [`native/gsm-dictionary-transfer/src/values.rs`](native/gsm-dictionary-transfer/src/values.rs) | Decodes large integer values stored in browser dictionaries. |
| `objc2` 0.6.5 | Objective-C runtime bridge | [`native/gsm-overlay/src/engines/livetext.rs`](native/gsm-overlay/src/engines/livetext.rs) (macos)<br>[`native/gsm-replay/vendor/kimochi-capture/src/macos.rs`](native/gsm-replay/vendor/kimochi-capture/src/macos.rs) (macos) | Calls native Apple recognition and window APIs from Rust. |
| `objc2-app-kit` 0.3.2 | AppKit bindings | [`src-tauri/src/window_platform.rs`](src-tauri/src/window_platform.rs) (macos) | Accesses the desktop host's native `NSWindow`. |
| `objc2-foundation` 0.3.2 | Foundation bindings | [`native/gsm-overlay/src/engines/livetext.rs`](native/gsm-overlay/src/engines/livetext.rs) (macos) | Marshals strings, data and geometry into Apple's Live Text APIs. |
| `open` 5.4.5 | Default application launcher | [`src-tauri/src/native.rs`](src-tauri/src/native.rs) | Opens a validated destination using the OS-selected application. |
| `ort` 2.0.0-rc.12 | ONNX Runtime bindings | [`native/gsm-mining/src/vad.rs`](native/gsm-mining/src/vad.rs)<br>[`native/gsm-overlay/src/inference.rs`](native/gsm-overlay/src/inference.rs) | Executes local inference sessions for recognition or voice activity detection. |
| `p256` 0.13.2 | P-256 ECDSA & OS RNG | [`src-tauri/src/dictionary_host.rs`](src-tauri/src/dictionary_host.rs)<br>[`native/gsm-runtime/src/remote_capture.rs`](native/gsm-runtime/src/remote_capture.rs) | Signs/verifies remote-capture challenges and supplies `OsRng` for Windows dictionary RSA keys. |
| `pep440_rs` 0.7.3 | Package version parsing | [`native/gsm-settings/src/profile_config.rs`](native/gsm-settings/src/profile_config.rs) (optional) | Compares historical profile versions under their original ordering rules. |
| `percent-encoding` 2.3.2 | Percent decoding | [`native/gsm-web/src/lib.rs`](native/gsm-web/src/lib.rs) | Decodes URL components consumed by native web handlers. |
| `pipewire` 0.10.1 | Linux PipeWire capture | [`native/gsm-replay/vendor/kimochi-capture/src/audio/linux.rs`](native/gsm-replay/vendor/kimochi-capture/src/audio/linux.rs) (linux) | Captures desktop video and audio streams on Wayland/Linux inside `kimochi-capture`. |
| `png` 0.18.1 | PNG encoding | [`native/gsm-replay/vendor/kimochi-capture/src/lib.rs`](native/gsm-replay/vendor/kimochi-capture/src/lib.rs) | Encodes captured frames inside `kimochi-capture`. |
| `prost` 0.14.5 | Protocol Buffers | [`native/gsm-overlay/src/engines/lens.rs`](native/gsm-overlay/src/engines/lens.rs) | Encodes and decodes the message format required by the Lens client. |
| `prost` 0.14.4 | Protocol Buffers | `scripts/OneShotOCR/src/lens.rs` | Encodes and decodes the Lens protobuf format in OneShotOCR. |
| `rand` 0.10.2 | Random number generation | `scripts/OneShotOCR/src/lens.rs` | Generates request IDs in the retained OneShotOCR submodule. |
| `rapidfuzz` 0.5.0 | Fuzzy string matching | [`native/gsm-text-preview/src/hook_ranking/comparison.rs`](native/gsm-text-preview/src/hook_ranking/comparison.rs)<br>[`native/gsm-mining/src/text.rs`](native/gsm-mining/src/text.rs) | Computes string similarity for matching text and ranking candidates. |
| `rdev` 0.5.3 | Global input events | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Receives system keyboard events outside the focused application. |
| `regex` 1.13.1 | Regular expressions | [`src-tauri/src/obs/scenes.rs`](src-tauri/src/obs/scenes.rs)<br>[`native/gsm-history/src/search.rs`](native/gsm-history/src/search.rs)<br>[`native/gsm-text-preview/src/lib.rs`](native/gsm-text-preview/src/lib.rs)<br>[`native/gsm-mining/src/ai.rs`](native/gsm-mining/src/ai.rs)<br>[`native/gsm-web/src/goal_edit.rs`](native/gsm-web/src/goal_edit.rs)<br>[`native/gsm-packages/src/log_archive.rs`](native/gsm-packages/src/log_archive.rs)<br>[`native/gsm-texthook/src/protocol.rs`](native/gsm-texthook/src/protocol.rs) | Linear-time regex engine across workspace crates. |
| `regex` 1.12.3 | Regular expressions | [`GSM_Overlay/input_server/language/src/mining.rs`](GSM_Overlay/input_server/language/src/mining.rs) | Compiles markup-stripping patterns in the standalone input server lockfile. |
| `regex-syntax` 0.8.11 | Regex syntax tree | [`native/gsm-text-preview/src/language.rs`](native/gsm-text-preview/src/language.rs) | Inspects parsed expressions when determining supported language patterns. |
| `reqwest` 0.13.5 | HTTP client | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`native/gsm-agent/src/wine.rs`](native/gsm-agent/src/wine.rs) (optional)<br>[`native/gsm-downloads/src/lib.rs`](native/gsm-downloads/src/lib.rs)<br>[`native/gsm-mining/src/ai.rs`](native/gsm-mining/src/ai.rs)<br>[`native/gsm-overlay/src/models.rs`](native/gsm-overlay/src/models.rs)<br>[`native/gsm-packages/src/lib.rs`](native/gsm-packages/src/lib.rs)<br>[`native/gsm-web/src/tadoku/client.rs`](native/gsm-web/src/tadoku/client.rs)<br>[`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs) | Unified HTTP transport (`rustls-no-provider` + `ring`) across the entire workspace and input server, matching `tauri-plugin-updater`. |
| `reqwest` 0.13.4 | HTTP client | `scripts/OneShotOCR/src/lens.rs` | HTTP transport in the retained OneShotOCR submodule. |
| `rfd` 0.15.4 | Native file and message dialogs | [`src-tauri/src/native.rs`](src-tauri/src/native.rs) | Presents interactive desktop dialogs through the platform toolkit (`xdg-portal` + `tokio` on Linux). |
| `rodio` 0.23.0 | Audio playback | [`src-tauri/src/card_dialog/editor.rs`](src-tauri/src/card_dialog/editor.rs) | Plays sound in the card editor using the desktop audio device. |
| `rsa` 0.9.10 | RSA keys | [`src-tauri/src/dictionary_host.rs`](src-tauri/src/dictionary_host.rs) (windows) | Generates key material used for browser dictionary identity. |
| `rtrb` 0.4.1 | Lock-free ring buffer | [`native/gsm-replay/vendor/kimochi-capture/src/lib.rs`](native/gsm-replay/vendor/kimochi-capture/src/lib.rs) | Transfers real-time captured audio samples off callback threads without locking. |
| `rusqlite` 0.32.1 | SQLite bindings | [`native/gsm-db/src/lib.rs`](native/gsm-db/src/lib.rs)<br>[`native/gsm-dictionary-transfer/src/lib.rs`](native/gsm-dictionary-transfer/src/lib.rs)<br>[`native/gsm-history/src/lib.rs`](native/gsm-history/src/lib.rs)<br>[`GSM_Overlay/input_server/language/src/vocabulary.rs`](GSM_Overlay/input_server/language/src/vocabulary.rs) | Executes typed SQLite queries, migrations, or vocabulary indexing against bundled SQLite. |
| `rustix` 1.1.6 | Linux system calls | [`src-tauri/src/linux_wine.rs`](src-tauri/src/linux_wine.rs) (linux) | Reads process identity and OS parameters for Wine process discovery. |
| `rustls` 0.23.46 | TLS crypto provider wiring | [`native/gsm-agent/src/wine.rs`](native/gsm-agent/src/wine.rs) (optional)<br>[`native/gsm-downloads/src/lib.rs`](native/gsm-downloads/src/lib.rs)<br>[`native/gsm-mining/src/lib.rs`](native/gsm-mining/src/lib.rs)<br>[`native/gsm-web/src/tadoku/client.rs`](native/gsm-web/src/tadoku/client.rs) | Installs the `ring` `CryptoProvider` for `reqwest 0.13` (`rustls-no-provider`) without pulling `aws-lc-rs`. |
| `rustls` 0.23.45 | TLS crypto provider wiring | [`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs) | Installs the `ring` `CryptoProvider` for `reqwest 0.13` in the standalone input server lockfile. |
| `screencapturekit` 10.0.3 | macOS ScreenCaptureKit | [`native/gsm-replay/vendor/kimochi-capture/src/macos.rs`](native/gsm-replay/vendor/kimochi-capture/src/macos.rs) (macos) | Captures macOS 14+ window/display video and audio inside `kimochi-capture`. |
| `sdl2` 0.38.0 | Native controller support | [`GSM_Overlay/input_server/src/sdl_gamepad.rs`](GSM_Overlay/input_server/src/sdl_gamepad.rs) (windows) | Supplies the Windows extended controller backend alongside XInput. |
| `semver` 1.0.28 | Semantic version comparison | [`src-tauri/src/update_manager.rs`](src-tauri/src/update_manager.rs)<br>[`native/gsm-packages/src/updates.rs`](native/gsm-packages/src/updates.rs) | Parses and compares release versions using SemVer precedence. |
| `serde` 1.0.229 | Typed serialization | `gsm-db`, `gsm-desktop`, `gsm-downloads`, `gsm-history`, `gsm-intake`, `gsm-mining`, `gsm-ocr-frame`, `gsm-overlay`, `gsm-packages`, `gsm-replay`, `gsm-text-preview`, `gsm-web`, `kimochi-capture` | Derives or implements serialization for persisted data and messages across the workspace. |
| `serde` 1.0.228 | Typed serialization | [`GSM_Overlay/input_server/language/src/lib.rs`](GSM_Overlay/input_server/language/src/lib.rs)<br>[`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Typed serialization in the standalone input server workspace. |
| `serde_json` 1.0.154 | JSON encoding and decoding | `gsm-agent`, `gsm-capture`, `gsm-db`, `gsm-desktop`, `gsm-dictionary-transfer`, `gsm-downloads`, `gsm-history`, `gsm-intake`, `gsm-mining`, `gsm-overlay`, `gsm-packages`, `gsm-replay`, `gsm-runtime`, `gsm-settings`, `gsm-text-preview`, `gsm-texthook`, `gsm-web` | Reads and writes JSON values at configuration, storage, IPC, and service boundaries. |
| `serde_json` 1.0.150 | JSON encoding and decoding | [`GSM_Overlay/input_server/language/src/lib.rs`](GSM_Overlay/input_server/language/src/lib.rs)<br>[`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Reads and writes JSON messages in the standalone input server workspace. |
| `sha2` 0.10.9 | SHA-2 digests | `gsm-agent` (optional), `gsm-capture`, `gsm-desktop`, `gsm-dictionary-transfer`, `gsm-downloads`, `gsm-history`, `gsm-mining`, `gsm-overlay`, `gsm-sudachi`, `gsm-web` | Computes SHA-256 hashes for asset verification, cache keys, and protocol authentication. |
| `shell-words` 1.1.1 | Shell argument parsing | [`src-tauri/src/obs/process.rs`](src-tauri/src/obs/process.rs)<br>[`native/gsm-mining/src/ffmpeg.rs`](native/gsm-mining/src/ffmpeg.rs) | Preserves quoted arguments when splitting user-specified CLI options. |
| `smallvec` 1.16.5 | Inline vectors | [`native/gsm-history/src/recycled.rs`](native/gsm-history/src/recycled.rs)<br>gsm-intake · [`native/gsm-native/src/dialogue_journal.rs`](native/gsm-native/src/dialogue_journal.rs) | Keeps short, frequently allocated text or journal buffers inline. |
| `snap` 1.1.2 | Snappy decompression | [`native/gsm-dictionary-transfer/src/values.rs`](native/gsm-dictionary-transfer/src/values.rs) | Reads Snappy-compressed dictionary values during transfer. |
| `softbuffer` 0.4.8 | Software-rendered window buffers | `scripts/OneShotOCR/src/overlay.rs` | Displays the standalone OneShotOCR selector's pixel buffer. |
| `steamlocate` 2.1.1 | Steam library discovery | [`src-tauri/src/game_launcher/steam.rs`](src-tauri/src/game_launcher/steam.rs) (windows) | Locates installed Steam games and launch metadata on Windows. |
| `sudachi` 0.6.10 | Japanese morphological analysis | [`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs) | Loads dictionaries and splits Japanese text into tokens. |
| `tauri` 2.12.5 | Native desktop host | [`src-tauri/src/main.rs`](src-tauri/src/main.rs) | Provides the window lifecycle, command bridge, menus, and tray integration. |
| `tauri-plugin-global-shortcut` 2.4.1 | Desktop shortcut integration | [`src-tauri/src/main.rs`](src-tauri/src/main.rs) | Registers the application's OS-level shortcut handlers. |
| `tauri-plugin-notification` 2.8.1 | Desktop notifications | [`src-tauri/src/main.rs`](src-tauri/src/main.rs) (non-Windows) | Sends desktop notifications on Linux and macOS (Windows uses WinRT `UI_Notifications` directly). |
| `tauri-plugin-single-instance` 2.5.5 | Single-instance handling | [`src-tauri/src/main.rs`](src-tauri/src/main.rs) | Routes repeat launches back to the existing desktop process. |
| `tauri-plugin-updater` 2.14.1 | Desktop updates | [`src-tauri/src/main.rs`](src-tauri/src/main.rs) | Registers signed-update handling with the native application. |
| `tempfile` 3.27.0 | Temporary files and directories | `gsm-db`, `gsm-desktop`, `gsm-dictionary-transfer`, `gsm-downloads`, `gsm-history`, `gsm-mining`, `gsm-overlay`, `gsm-packages`, `gsm-replay`, `gsm-web` | Owns cleanup of atomic staging files, downloads, and isolated directories. |
| `tokio` 1.54.1 | Asynchronous runtime | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs)<br>[`native/gsm-mining/src/ai.rs`](native/gsm-mining/src/ai.rs)<br>[`native/gsm-runtime/src/lib.rs`](native/gsm-runtime/src/lib.rs) | Drives timers, sockets, tasks, and synchronization across the desktop workspace. |
| `tokio` 1.52.3 | Asynchronous runtime | [`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs)<br>[`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Drives async tasks and sockets in the standalone input server workspace (`process` feature trimmed). |
| `tokio-tungstenite` 0.28.0 | Async WebSockets | [`src-tauri/src/obs_service.rs`](src-tauri/src/obs_service.rs)<br>[`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs)<br>[`native/gsm-runtime/src/lib.rs`](native/gsm-runtime/src/lib.rs) | Provides Tokio-integrated WebSockets and re-exports `tungstenite` message types. |
| `tokio-tungstenite` 0.21.0 | Async WebSockets | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Provides WebSocket server transport in the standalone input server. |
| `tokio-util` 0.7.20 | Tokio task/cancellation helpers | [`src-tauri/src/obs/remote.rs`](src-tauri/src/obs/remote.rs) | Provides cancellation tokens and async stream helpers in desktop services. |
| `toml` 1.2.1+spec-1.1.0 | TOML parsing | [`native/gsm-settings/src/profile_config/legacy.rs`](native/gsm-settings/src/profile_config/legacy.rs) (optional) | Reads legacy TOML metadata during profile upgrade. |
| `tower-http` 0.6.11 | HTTP file services | [`native/gsm-mining/src/gateway/reader_audio.rs`](native/gsm-mining/src/gateway/reader_audio.rs) | Serves reader audio through the HTTP file service. |
| `tracing` 0.1.44 | Structured diagnostics | [`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs)<br>[`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Emits diagnostic events for input and language operations. |
| `tracing-subscriber` 0.3.23 | Tracing output subscriber | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) | Connects the input server's tracing events to formatted log output. |
| `trash` 5.2.9 | System trash integration | [`src-tauri/src/mining/clip_library.rs`](src-tauri/src/mining/clip_library.rs) | Moves deleted media to the user's recoverable trash. |
| `tray-icon` 0.24.2 | Native tray menus | `scripts/OneShotOCR/src/app.rs` | Exposes the standalone OneShotOCR utility's tray controls. |
| `tungstenite` 0.28.0 | Synchronous WebSockets | [`native/gsm-capture/src/obs.rs`](native/gsm-capture/src/obs.rs) | Provides the synchronous OBS WebSocket client used by `gsm-capture`. |
| `unicode-normalization` 0.1.26 | Unicode normalization | [`native/gsm-intake/src/stats.rs`](native/gsm-intake/src/stats.rs)<br>[`native/gsm-text-preview/src/lib.rs`](native/gsm-text-preview/src/lib.rs)<br>[`native/gsm-overlay/src/ocr.rs`](native/gsm-overlay/src/ocr.rs) | Normalizes text before matching, indexing, or tokenization. |
| `unicode-normalization` 0.1.25 | Unicode normalization | [`GSM_Overlay/input_server/language/src/vocabulary.rs`](GSM_Overlay/input_server/language/src/vocabulary.rs) | Normalizes vocabulary keys in the standalone input server lockfile. |
| `unicode-segmentation` 1.13.3 | Unicode grapheme boundaries | [`src-tauri/src/text_intake/overlay_control.rs`](src-tauri/src/text_intake/overlay_control.rs) | Splits text safely at Unicode grapheme/word boundaries in desktop UI/mining logic. |
| `url` 2.5.8 | URL parsing and construction | [`src-tauri/src/agent.rs`](src-tauri/src/agent.rs)<br>[`native/gsm-history/src/kechimochi/metadata.rs`](native/gsm-history/src/kechimochi/metadata.rs)<br>[`native/gsm-mining/src/gateway/media_search.rs`](native/gsm-mining/src/gateway/media_search.rs) | Validates, encodes and resolves URLs using a structured representation. |
| `uuid` 1.29.2 | Unique identifiers | `gsm-agent`, `gsm-desktop`, `gsm-dictionary-transfer`, `gsm-history`, `gsm-intake`, `gsm-mining`, `gsm-overlay`, `gsm-packages`, `gsm-runtime`, `gsm-settings`, `gsm-web` | Creates identifiers for records, jobs, Lens request IDs, temporary names, and snapshots. |
| `web_atoms` 0.2.6 | HTML entity tables | [`src-tauri/src/anki_group/markup.rs`](src-tauri/src/anki_group/markup.rs) | Provides standard HTML character-reference replacements (aligned with `tauri-utils` `markup5ever 0.39`). |
| `webview2-com` 0.39.1 | Windows WebView2 bindings | [`src-tauri/src/memory.rs`](src-tauri/src/memory.rs) (windows) | Calls the embedded browser's native controller APIs. |
| `winapi` 0.3.9 | Windows SDK bindings | [`GSM_Overlay/input_server/src/main.rs`](GSM_Overlay/input_server/src/main.rs) (windows)<br>[`native/windows-audio-capture/src/main.rs`](native/windows-audio-capture/src/main.rs) | Calls Windows input and audio interfaces from the standalone helpers (no longer in `gsm-desktop` on Windows). |
| `windows` 0.62.2 | Windows platform APIs | `gsm-capture`, `gsm-desktop`, `gsm-overlay`, `gsm-replay`, `gsm-texthook`, `gsm-window-geometry`, `kimochi-capture` (windows) | Typed Win32/WinRT operations for capture, tray, notifications, hotkeys, and window geometry (unused WGC/D3D11 features trimmed from `gsm-desktop`). |
| `windows-capture` 2.0.1 | Windows Graphics Capture | [`native/gsm-replay/vendor/kimochi-capture/src/windows.rs`](native/gsm-replay/vendor/kimochi-capture/src/windows.rs) (windows) | Captures Windows game frames for `gsm-replay`. |
| `windows-core` 0.62.2 | COM/WinRT core types | [`native/gsm-replay/vendor/kimochi-capture/src/windows.rs`](native/gsm-replay/vendor/kimochi-capture/src/windows.rs) (windows) | Supports COM interfaces inside `kimochi-capture`. |
| `windows-sys` 0.61.2 | Low-level Win32 bindings | [`native/gsm-settings/src/lib.rs`](native/gsm-settings/src/lib.rs) (windows)<br>[`native/gsm-runtime/src/process.rs`](native/gsm-runtime/src/process.rs) (windows) | Low-level Win32 process and path calls. |
| `windows-sys` 0.59.0 | Low-level Win32 bindings | [`native/gsm-overlay/src/scheduling.rs`](native/gsm-overlay/src/scheduling.rs) (windows)<br>`scripts/OneShotOCR/src/overlay.rs` (windows) | Low-level Win32 priority/window calls (`Win32_System_LibraryLoader` trimmed from `gsm-overlay`). |
| `winit` 0.30.13 | Window and event loop | `scripts/OneShotOCR/src/app.rs` | Drives standalone OneShotOCR selection windows and native input events. |
| `x11rb` 0.13.2 | X11 protocol client | [`native/gsm-capture/src/linux.rs`](native/gsm-capture/src/linux.rs) (linux)<br>[`native/gsm-replay/vendor/kimochi-capture/src/linux_x11.rs`](native/gsm-replay/vendor/kimochi-capture/src/linux_x11.rs) (linux) | Queries X11 window geometry and captures X11 frames on Linux. |
| `xcap` 0.9.10 | Screen and window capture | [`src-tauri/src/overlay.rs`](src-tauri/src/overlay.rs)<br>[`native/gsm-capture/src/lib.rs`](native/gsm-capture/src/lib.rs) | Enumerates or captures monitors and windows. |
| `xcap` 0.9.7 | Screen and window capture | `scripts/OneShotOCR/src/capture.rs` | Screen capture in the retained OneShotOCR submodule. |
| `zip` 9.5.1 | ZIP archives | [`src-tauri/src/dictionary_host.rs`](src-tauri/src/dictionary_host.rs)<br>[`native/gsm-history/src/game_archive.rs`](native/gsm-history/src/game_archive.rs)<br>[`native/gsm-overlay/src/models.rs`](native/gsm-overlay/src/models.rs)<br>[`native/gsm-packages/src/lib.rs`](native/gsm-packages/src/lib.rs)<br>[`native/gsm-web/src/yomitan_frequency.rs`](native/gsm-web/src/yomitan_frequency.rs) | Single workspace ZIP reader/writer (`deflate-flate2-zlib-rs`, matching `tauri-plugin-updater` and dropping `zopfli`). |
| `zip` 9.4.1 | ZIP archives | [`GSM_Overlay/input_server/language/src/sudachi.rs`](GSM_Overlay/input_server/language/src/sudachi.rs) | Extracts downloaded Sudachi dictionaries (`deflate-flate2-zlib-rs`) in the standalone input server lockfile. |

#### Native, packaging and vendor inputs

| Package | Purpose | Usage | Justification |
| --- | --- | --- | --- |
| `Hachidori` 0.5.2 | Dictionary lookup | [`GSM_Overlay/hachidori/manifest.json`](GSM_Overlay/hachidori/manifest.json) | Bundled dictionary extension integrated through the GSM Hachidori bridge. |
| `Jiten Reader` 1.4.2 | Reader integration | [`vendor/jiten-reader-release.json`](vendor/jiten-reader-release.json) | Assembled with GSM's settings bridge and parser hooks. |
| `Jiten.Parser rewrite rules` a2fd4a6ccbbc | Japanese morphological rewrite rules | [`GSM_Overlay/third_party/jiten-parser/manifest.json`](GSM_Overlay/third_party/jiten-parser/manifest.json) | Applied by `GSM_Overlay/input_server/language/src/jiten_rules.rs`. |
| `OwOtan` 26.11.9.10 | Dictionary lookup | [`vendor/owotan-release.json`](vendor/owotan-release.json) | Bundled dictionary extension assembled via `npm run build:owotan`. |
| `Yomitan` 26.11.25.0 | Dictionary lookup | [`vendor/yomitan-release.json`](vendor/yomitan-release.json) | Bundled dictionary extension assembled via `npm run build:yomitan`. |
| `libasound2t64 \| libasound2` | ALSA output | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Audio library across Debian's t64 ABI transition. |
| `libayatana-appindicator3-1` | System tray | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Exposes the Linux tray indicator. |
| `libgtk-layer-shell0` (recommends) | Wayland layer-shell overlay | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Optional Wayland overlay positioning loaded via `libloading`. |
| `libpipewire-0.3-0t64 \| libpipewire-0.3-0` | PipeWire capture/audio | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Runtime PipeWire library for Linux replay capture. |
| `libudev1` | Linux input-device discovery | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Runtime udev library for bundled input server / controller discovery. |
| `libwebkit2gtk-4.1-0` | Linux webview | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Renders the Tauri UI on GTK. |
| `libxdo3` | Desktop input integration | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Shared X11 input library declared by the bundle. |
| `libxtst6` | XTest input integration | [`src-tauri/tauri.bundle.conf.json`](src-tauri/tauri.bundle.conf.json) | Runtime XTest library for the Linux input server. |
| `Microsoft.CognitiveServices.Speech` 1.41.1 | Windows embedded speech recognition | [`native/windows-speech-recognition/CMakeLists.txt`](native/windows-speech-recognition/CMakeLists.txt) | Helper links the SDK and delay-loads its core DLL; pinned ABI matches embedded speech runtime. |
| `MinHook` 1.3.4 | Native hook support | [`native/game-background-hooks/CMakeLists.txt`](native/game-background-hooks/CMakeLists.txt) | Compiled into the Windows helper DLL (vendored version and license in `NOTICE.md`). |
| `vita-vn-ocr` b02e81205fa4 / 205f47ec4e56 | OCR recognizer and spotter | [`native/vita-ocr/CMakeLists.txt`](native/vita-ocr/CMakeLists.txt) | C targets compile checksum-verified upstream sources pinned in `desktop-source-lock.json` and `source-lock.json`. |

### Development, build and test

#### JavaScript

| Package | Purpose | Usage | Justification |
| --- | --- | --- | --- |
| `@sveltejs/vite-plugin-svelte` 7.3.1 | Svelte compilation | texthooker · [`texthooker/svelte.config.js`](texthooker/svelte.config.js) | Compiles Svelte components through Vite for both app and library builds. |
| `@tailwindcss/vite` 4.3.3 | Tailwind build integration | Root · [`electron-src/renderer/vite.config.ts`](electron-src/renderer/vite.config.ts)<br>texthooker · [`texthooker/vite.main.config.ts`](texthooker/vite.main.config.ts) | Adds Tailwind CSS compilation to the Vite build. |
| `@tauri-apps/cli` 2.12.4 | Native desktop CLI | Root · [`scripts/build-native-desktop.mjs`](scripts/build-native-desktop.mjs) | Runs Tauri development and packaging commands. |
| `@tsconfig/svelte` 5.0.8 | Compiler settings | texthooker · [`texthooker/tsconfig.json`](texthooker/tsconfig.json) | Supplies the base TypeScript configuration extended by texthooker. |
| `@types/node` 26.4.0 | Node API declarations | Root · [`tsconfig.json`](tsconfig.json) | Provides Node types for Vitest, build scripts, and renderer tooling. |
| `@types/react` 19.2.18 | React and JSX declarations | Root · [`electron-src/renderer/src/App.tsx`](electron-src/renderer/src/App.tsx) | Type-checks JSX elements, component props, and hooks. |
| `@types/react-dom` 19.2.3 | DOM renderer declarations | Root · [`electron-src/renderer/src/main.tsx`](electron-src/renderer/src/main.tsx) | Types `createRoot` and DOM portal calls. |
| `@types/sortablejs` 1.15.9 | SortableJS declarations | texthooker · [`texthooker/src/components/ReplacementSettingsList.svelte`](texthooker/src/components/ReplacementSettingsList.svelte) | Types list-reorder callbacks in the Svelte settings component. |
| `@vitejs/plugin-react` 6.1.0 | React build integration | Root · [`electron-src/renderer/vite.config.ts`](electron-src/renderer/vite.config.ts) | Transforms JSX and provides React refresh in Vite. |
| `archiver` 7.0.1 | ZIP creation | Root (`devDependencies`) · [`scripts/package-native-portable.mjs`](scripts/package-native-portable.mjs)<br>[`scripts/package-agent-runtime.mjs`](scripts/package-agent-runtime.mjs)<br>[`scripts/dictionary-fixture.mjs`](scripts/dictionary-fixture.mjs) | Packages portable native releases, agent runtimes, and dictionary test fixtures. |
| `daisyui` 5.7.22 | UI theme and components | Root · [`electron-src/renderer/src/theme.css`](electron-src/renderer/src/theme.css) | Supplies component classes and themes for the desktop renderer and overlay theme sync. |
| `daisyui` 5.7.50 | UI theme and components | texthooker · [`texthooker/src/app.css`](texthooker/src/app.css) | Supplies component classes and themes for the texthooker stylesheet. |
| `frida` `^17.16.4` (on-demand) | Native instrumentation probes | [`scripts/engine-hooks/package.json`](scripts/engine-hooks/package.json) · `scripts/engine-hooks/*.mjs` | Isolated maintainer-only Frida probe tooling; excluded from root `npm ci` (`npm --prefix scripts/engine-hooks install`). |
| `js-yaml` 4.3.2 | YAML parsing | Root · [`tests/build/release_build_contract.test.ts`](tests/build/release_build_contract.test.ts) | Validates release workflow YAML contracts in Vitest. |
| `jsdom` 30.0.1 | DOM test environment | Root · [`vitest.config.ts`](vitest.config.ts)<br>[`tests/web/tadoku_sync.test.cjs`](tests/web/tadoku_sync.test.cjs) | Runs renderer and web component tests under Node. |
| `jsdom` 30.1.3 | DOM test environment | texthooker · [`texthooker/vitest.config.ts`](texthooker/vitest.config.ts) | Runs Svelte component tests under Node. |
| `png-to-ico` `^3.0.2` (on-demand) | Windows icon encoder | [`scripts/icon-tools/package.json`](scripts/icon-tools/package.json) · [`scripts/generate_icons.js`](scripts/generate_icons.js) | Isolated maintainer-only `.ico` generator; excluded from root `npm ci` (`npm --prefix scripts/icon-tools install`). |
| `prettier` 3.9.10 | Source formatting | texthooker · [`texthooker/.prettierrc`](texthooker/.prettierrc) | Applies the checked-in texthooker formatting configuration. |
| `proper-lockfile` 4.1.2 | Cross-process file locks | Root (`devDependencies`) · [`scripts/extension-build.mjs`](scripts/extension-build.mjs) | Serializes concurrent browser extension assembly runs (`build:readers`). |
| `rollup` 4.65.0 | Optional peer for singlefile plugin | texthooker · [`texthooker/vite.main.config.ts`](texthooker/vite.main.config.ts) | Flagged for review; satisfies `vite-plugin-singlefile` optional peer resolution. |
| `semver` 7.8.5 | Release version handling | Root (`devDependencies`) · [`scripts/generate-texthook-manifest.mjs`](scripts/generate-texthook-manifest.mjs)<br>[`scripts/prepare-texthook-catalog.mjs`](scripts/prepare-texthook-catalog.mjs) | Validates and sorts semantic versions in texthook release catalog scripts. |
| `sharp` `^0.35.5` (on-demand) | Image processing | [`scripts/icon-tools/package.json`](scripts/icon-tools/package.json) · [`scripts/generate_icons.js`](scripts/generate_icons.js) | Isolated maintainer-only icon resizer; excluded from root `npm ci` (`npm --prefix scripts/icon-tools install`). |
| `svelte-check` 4.7.7 | Svelte diagnostics | texthooker · [`.github/workflows/test_texthooker.yml`](.github/workflows/test_texthooker.yml) | CI checks Svelte markup, bindings, and TypeScript together. |
| `tailwindcss` 4.3.3 | CSS generation | Root · [`electron-src/renderer/src/styles.css`](electron-src/renderer/src/styles.css)<br>texthooker · [`texthooker/src/app.css`](texthooker/src/app.css) | Compiles the utility classes referenced by the UIs. |
| `typescript` 6.0.3 | TypeScript compiler | Root · [`tsconfig.json`](tsconfig.json)<br>texthooker · [`texthooker/tsconfig.json`](texthooker/tsconfig.json) | Type-checks renderer, tests, and texthooker sources. |
| `vite` 8.3.5 | Web build and dev server | Root · [`electron-src/renderer/vite.config.ts`](electron-src/renderer/vite.config.ts)<br>texthooker · [`texthooker/vite.main.config.ts`](texthooker/vite.main.config.ts) | Builds and serves the renderer and texthooker bundles. |
| `vite-plugin-singlefile` 2.3.4 | Single-file output | texthooker · [`texthooker/vite.main.config.ts`](texthooker/vite.main.config.ts) | Inlines texthooker into a single HTML template served by GSM. |
| `vitest` 4.1.12 | Component and unit tests | Root · [`vitest.config.ts`](vitest.config.ts)<br>texthooker · [`texthooker/vitest.config.ts`](texthooker/vitest.config.ts) | Runs unit and component test suites. |
| `ws` 8.21.3 | Node WebSocket transport | Root (`devDependencies`) · [`scripts/restart-gsm.mjs`](scripts/restart-gsm.mjs) | Connects the developer agent-restart script to GSM's local control socket. |
| `yauzl` 3.4.0 | ZIP extraction | Root (`devDependencies`) · [`scripts/sync-extension-release.mjs`](scripts/sync-extension-release.mjs)<br>[`scripts/dictionary-fixture.mjs`](scripts/dictionary-fixture.mjs)<br>[`scripts/zip-extract.ts`](scripts/zip-extract.ts) | Reads ZIP entries lazily for extension syncing, portable packaging tests, and fixtures. |

#### Rust

| Package | Purpose | Usage | Justification |
| --- | --- | --- | --- |
| `cc` 1.11.1 | C/Obj-C build helper | [`native/gsm-capture/build.rs`](native/gsm-capture/build.rs) (build)<br>[`native/gsm-replay/build.rs`](native/gsm-replay/build.rs) (build) | Compiles platform helper shims during Cargo build scripts. |
| `flate2` 1.1.11 | Build-time asset compression | [`native/gsm-web/build.rs`](native/gsm-web/build.rs) (build) | Compresses embedded web assets at build time. |
| `gsm-db` 0.1.0 | SQLite test fixtures | [`native/gsm-mining/src/gateway.rs`](native/gsm-mining/src/gateway.rs) (dev)<br>[`native/gsm-web/examples/report_benchmark.rs`](native/gsm-web/examples/report_benchmark.rs) (dev) | Sets up real SQLite fixtures for mining and web tests/benchmarks. |
| `hound` 3.5.1 | WAV fixture reading/writing | [`native/gsm-replay/tests/`](native/gsm-replay/Cargo.toml) (dev) | Verifies exported replay audio tracks in tests. |
| `rusqlite` 0.32.1 | SQLite test assertions | [`src-tauri/src/cron.rs`](src-tauri/src/cron.rs) (dev)<br>[`native/gsm-web/examples/report_benchmark.rs`](native/gsm-web/examples/report_benchmark.rs) (dev) | Queries test databases directly in desktop and web tests. |
| `serde_json` 1.0.154 | Build-time manifest JSON | [`native/gsm-web/build.rs`](native/gsm-web/build.rs) (build) | Generates embedded web asset metadata during builds. |
| `sha2` 0.10.9 | Build/test SHA-256 checks | [`native/gsm-agent/build.rs`](native/gsm-agent/build.rs) (build)<br>[`native/gsm-web/build.rs`](native/gsm-web/build.rs) (build)<br>[`native/gsm-packages/tests/packages.rs`](native/gsm-packages/tests/packages.rs) (dev) | Verifies devkit/asset hashes in build scripts and package test fixtures. |
| `tauri-build` 2.7.4 | Tauri build integration | [`src-tauri/build.rs`](src-tauri/build.rs) (build) | Generates native application resources and build-time configuration. |
| `tauri-winres` 0.3.7 | Windows resource generation | [`GSM_Overlay/input_server/build.rs`](GSM_Overlay/input_server/build.rs) (build) | Builds the input server's Windows executable resources. |
| `tempfile` 3.27.0 | Temporary test directories | [`native/gsm-settings/src/paths.rs`](native/gsm-settings/src/paths.rs) (dev)<br>[`native/gsm-text-preview/tests/hook_ranking.rs`](native/gsm-text-preview/tests/hook_ranking.rs) (dev) | Isolates filesystem state in unit and integration tests. |
| `tokio` 1.54.1 | Async tests & examples | [`native/gsm-intake/examples/clipboard_notify.rs`](native/gsm-intake/examples/clipboard_notify.rs) (dev, windows)<br>[`native/gsm-mining/src/ai.rs`](native/gsm-mining/src/ai.rs) (dev) | Runs async tests and Windows clipboard examples. |
| `windows` 0.62.2 | Windows example/test APIs | gsm-intake · [`src-tauri/src/text_intake/clipboard_windows.rs`](src-tauri/src/text_intake/clipboard_windows.rs) (dev, windows) | Supports Windows clipboard notification tests/examples. |

#### Native, packaging and vendor inputs (build/tooling)

| Package | Purpose | Usage | Justification |
| --- | --- | --- | --- |
| `flake-utils` 11707dc2f618 | Per-platform flake outputs | [`texthooker/flake.nix`](texthooker/flake.nix) (build) | `eachDefaultSystem` generates Nix build and dev-shell outputs. |
| `nixpkgs` 799ba5bffed0 | Nix package set | [`texthooker/flake.nix`](texthooker/flake.nix) (build) | Flagged for review; supplies stdenv, Node, and pnpm fetcher (Node pin predates pnpm 11.9 minimum). |
| `Frida Core devkit` 17.16.4 | Native agent ABI | [`native/gsm-agent/build.rs`](native/gsm-agent/build.rs) (build) | The `runtime`-feature build verifies and links a platform-specific devkit. |
| `OneShotOCR` c87f413ce502 | Submodule utility | [`.gitmodules`](.gitmodules) | Intentionally kept by maintainer (used for signing another project alongside benchmark references). |
| `ONNX Runtime` 1.24.2 (Intel macOS) | Intel macOS ORT CPU build | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | SHA-256 verified CPU dylib (`ort-sys` no longer ships an Intel macOS prebuilt). |
| `Microsoft.WebView2.FixedVersionRuntime` 158.0.4370.33 | Windows smoke test browser | [`.github/actions/desktop-webview2/action.yml`](.github/actions/desktop-webview2/action.yml) | SHA-256 verified Fixed Version WebView2 for deterministic Windows CI smoke tests. |

## Flagged for Review

### Needs review

| Declaration | Package | Evidence | Finding and recommendation |
| --- | --- | --- | --- |
| `texthooker/package.json` | `rollup` 4.65.0 | [`texthooker/vite.main.config.ts`](texthooker/vite.main.config.ts) | `vite-plugin-singlefile` declares Rollup as an optional peer; verify output and types without it before dropping. |
| `texthooker/flake.nix` | `nixpkgs` 799ba5bffed0 | [`texthooker/flake.nix`](texthooker/flake.nix) | Pin selects Node 22.12.0 while pnpm 11.9.0 requires Node >= 22.13 and `texthooker` declares `>= 22.22.2`. Update the Nix toolchain and revalidate the dependency hash together. |
| `src-tauri/Cargo.toml` | `rfd` 0.15.4 + `ashpd` 0.11.1 (`tokio`) | [`src-tauri/Cargo.toml`](src-tauri/Cargo.toml) | Switched from `async-std` to `tokio` (dropping `async-fs`/`async-net`). Exercise a real Linux XDG desktop portal file chooser in CI or on a Linux desktop to confirm end-to-end portal behavior. |
| `native/gsm-replay/vendor/kimochi-capture/Cargo.toml` | `ashpd` 0.13.13 + `async-io` 2.6.0 (linux) | [`native/gsm-replay/vendor/kimochi-capture/Cargo.toml`](native/gsm-replay/vendor/kimochi-capture/Cargo.toml) | Linux currently resolves three `ashpd` minors across the workspace (`0.11.1` via `rfd`/`src-tauri`, `0.13.13` via `kimochi-capture`/`input_server`, `0.14.0` via `xcap`). Revisit when `rfd` and `kimochi-capture` converge on `ashpd 0.14` + `tokio`. |
| `native/gsm-overlay/Cargo.toml` | `windows-sys` 0.59.0 | [`native/gsm-overlay/src/scheduling.rs`](native/gsm-overlay/src/scheduling.rs) | Only crate in `gsm-desktop` still on `windows-sys 0.59` (others use `0.61.2`). Low-priority future bump to eliminate the duplicate `windows-sys` minor. |
| `scripts/zip-extract.ts` | `yauzl` 3.4.0 | [`scripts/zip-extract.ts`](scripts/zip-extract.ts) | Active in `scripts/sync-extension-release.mjs`, `scripts/dictionary-fixture.mjs`, and `scripts/package-native-portable.test.mjs`; keep unless all Node ZIP extraction moves to a single helper. |
| `.github/actions/desktop-rust/action.yml` | `libnss3` (distribution version) | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Explicit install for the Linux browser stack. Test the smoke suite on a clean Linux runner to establish whether the webview prerequisites already install it. |
| `.github/actions/desktop-rust/action.yml` | `libnspr4` (distribution version) | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Explicit install for the Linux browser stack. Test the smoke suite on a clean Linux runner to establish whether the webview prerequisites already install it. |

Note: `scripts/OneShotOCR` (`.gitmodules`, commit `c87f413ce502`) was audited and intentionally kept because the maintainer uses it to sign another project.

## Build and CI inputs

The desktop composite actions and workflows install GTK/WebKit, AppIndicator, RSVG, X11/XCB, GBM, PipeWire, ALSA, udev, Clang, NSS/NSPR, patchelf, FUSE, D-Bus, Xvfb, Openbox, and rclone on Linux, `sccache` across native jobs, Xcode 26 + Intel ORT on macOS, and pinned Fixed Version WebView2 on Windows. Windows CMake targets link SDK-provided `user32`, `dxguid`, `version`, `delayimp`, `ole32`, `windowsapp`, and SAPI; Unix OCR builds link `libm`.

The CI subtotal counts each external GitHub Action (14) and explicitly installed Linux apt package (21) once across `.github/workflows/` and `.github/actions/`.

| Action | Declared version or revision | Purpose | Workflow / action evidence |
| --- | --- | --- | --- |
| `actions/checkout` | `v4`, `v6`, `v7`, `3d3c42e5aac5ba805825da76410c181273ba90b1` | Check out source and requested submodules | `.github/workflows/desktop_ci.yml`, `desktop_smoke.yml`, `desktop_verify.yml`, `generate-star-history.yml`, `native_desktop.yml`, `test_texthooker.yml`, `update-hachidori.yml`, `windows-handoff.yml`, `windows_release_migration.yml` |
| `actions/setup-node` | `v4`, `v6`, `820762786026740c76f36085b0efc47a31fe5020` | Select the configured Node runtime and npm cache | `.github/actions/desktop-frontend/action.yml`, `.github/workflows/desktop_smoke.yml`, `native_desktop.yml`, `test_texthooker.yml`, `update-hachidori.yml`, `windows-handoff.yml`, `windows_release_migration.yml` |
| `actions/cache/restore` | `v6` | Restore Rust `sccache` archive | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) |
| `actions/cache/save` | `v6` | Save Rust `sccache` archive | [`.github/workflows/desktop_verify.yml`](.github/workflows/desktop_verify.yml)<br>[`.github/workflows/native_desktop.yml`](.github/workflows/native_desktop.yml) |
| `actions/upload-artifact` | `v4` | Preserve test and release outputs | `.github/actions/desktop-frontend/action.yml`, `.github/workflows/desktop_smoke.yml`, `native_desktop.yml` |
| `actions/download-artifact` | `v4` | Collect outputs from other jobs | `.github/workflows/desktop_smoke.yml`, `native_desktop.yml`, `windows_release_migration.yml` |
| `dtolnay/rust-toolchain` | `stable` | Install the Rust compiler toolchain | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml)<br>[`.github/workflows/windows-handoff.yml`](.github/workflows/windows-handoff.yml) |
| `mozilla-actions/sccache-action` | `fc920bf0ec8de6ee65d409111f7ec508035751ba` (v0.0.11, sccache v0.20.1) | Configure compiler caching | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) |
| `Swatinem/rust-cache` | `v2` | Restore Rust build cache in handoff job | [`.github/workflows/windows-handoff.yml`](.github/workflows/windows-handoff.yml) |
| `compnerd/gha-setup-swift` | `57fe462cd3c7b05ae8fcff79b00719312e305257` | Install Swift toolchain for macOS capture helpers | [`.github/workflows/native_desktop.yml`](.github/workflows/native_desktop.yml) |
| `signpath/github-action-submit-signing-request` | `b9d91eadd323de506c0c81cf0c7fe7438f3360fd` | Submit Windows release artifacts for signing | [`.github/workflows/native_desktop.yml`](.github/workflows/native_desktop.yml) |
| `pnpm/action-setup` | `v4` | Install pnpm for texthooker CI | [`.github/workflows/test_texthooker.yml`](.github/workflows/test_texthooker.yml) |
| `kitswas/generate-star-history` | `v1` | Generate the repository history graphic | [`.github/workflows/generate-star-history.yml`](.github/workflows/generate-star-history.yml) |
| `peter-evans/create-pull-request` | `5f6978faf089d4d20b00c7766989d076bb2fc7f1` | Propose an upstream Hachidori sync | [`.github/workflows/update-hachidori.yml`](.github/workflows/update-hachidori.yml) |

### Linux runner packages

Versions come from the runner's distribution.

| Package | Purpose and reason for installation | Workflow / action | Decision |
| --- | --- | --- | --- |
| `libwebkit2gtk-4.1-dev` | WebKitGTK headers for the embedded webview | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libayatana-appindicator3-dev` | Tray indicator headers | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `librsvg2-dev` | SVG rendering support in the GTK stack | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libxdo-dev` | X11 input support | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libgbm-dev` | Graphics buffer management for desktop capture | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libpipewire-0.3-dev` | PipeWire capture and media integration | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libclang-dev` | Clang library for native binding generation | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libudev-dev` | Linux input-device discovery | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libxcb-randr0-dev` | X11 display and monitor geometry | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libxcb-shm0-dev` | X11 shared-memory screen capture | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libxcb-xfixes0-dev` | X11 cursor and window capture support | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libxcb-shape0-dev` | X11 window-shape support | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libnspr4` | Portable runtime used by the browser libraries | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Review |
| `libnss3` | Browser security and certificate libraries | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Review |
| `libasound2-dev` | ALSA headers for the desktop audio backend | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `patchelf` | Set ELF metadata when bundling Linux binaries | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `libfuse2` | Run packaged AppImages | [`.github/actions/desktop-rust/action.yml`](.github/actions/desktop-rust/action.yml) | Keep |
| `dbus-x11` | D-Bus session daemon for headless Linux smoke tests | [`.github/workflows/desktop_smoke.yml`](.github/workflows/desktop_smoke.yml) | Keep |
| `xvfb` | Virtual display for graphical smoke tests | [`.github/workflows/desktop_smoke.yml`](.github/workflows/desktop_smoke.yml) | Keep |
| `openbox` | Window manager for graphical smoke tests | [`.github/workflows/desktop_smoke.yml`](.github/workflows/desktop_smoke.yml) | Keep |
| `rclone` | Publish staged release files | [`.github/workflows/native_desktop.yml`](.github/workflows/native_desktop.yml) | Keep |

## Verification

Verification on Windows (December 2026) measured the pruned lockfiles and executed the full Rust, TypeScript, Svelte, overlay, web, and script suites:

- **Lockfile reductions**:
  - Root `Cargo.lock`: **823 -> 791** packages (**-32**, **0 added**), dropping `pcre2`/`pcre2-sys` (bundled C), `fuzzy-regex`, `regress`, `fs2`, `tauri-plugin-clipboard-manager`, `wl-clipboard-rs`, `tree_magic_mini`, `async-fs`, `async-net`, `reqwest 0.12`, `zip 2` & `zip 4`, `zopfli`, `dirs 6`, `quinn*`, and `webpki-roots` without pulling `aws-lc-rs`.
  - Normal-edge unique crate count for `gsm-desktop` (`cargo tree --locked -p gsm-desktop --edges normal`): **438** on Windows x64, **551** on Linux x64, **455** on macOS arm64, **458** on macOS x64.
  - `GSM_Overlay/input_server/Cargo.lock`: **313 -> 305** packages (**-8**).
  - Root `package-lock.json`: **430 -> 364** distinct packages (**-66**, **0 added**; 274 `node_modules` tree entries removed).
  - `texthooker/pnpm-lock.yaml`: **275 -> 199** packages (**-76**, **0 added**).

| Check | Result |
| --- | --- |
| Desktop Rust check (`npm run check:desktop`) | `cargo check --locked --manifest-path src-tauri/Cargo.toml` passed with 0 errors and 0 warnings. |
| Rust workspace tests | `cargo test --workspace --exclude gsm-agent --locked -- --test-threads=1` passed **1,009 passed, 0 failed** (37 ignored; includes 414 `gsm-desktop`, 55 `gsm-mining`, 108 `gsm-overlay`, 74 `gsm-history`, 74 `kimochi-capture`, 42 `gsm-packages`, 37 `gsm-web`). |
| Rust agent tests | `cargo test -p gsm-agent --locked` passed **12 passed, 0 failed**. |
| Input server & language workspace | `cargo test --workspace --manifest-path GSM_Overlay/input_server/Cargo.toml --locked` passed **72 passed, 0 failed** (41 `gsm_overlay_server` + 31 `gsm-sudachi`, 7 ignored). |
| Standalone Windows audio helper | `cargo test --manifest-path native/windows-audio-capture/Cargo.toml --locked` passed **7 passed, 0 failed**. |
| Renderer build & theme sync | `npm run build:renderer` and `npm run sync:theme -- --check` passed. |
| Desktop Vitest (`npm run test:ts`) | **115/115 test files, 1,179/1,179 tests passed** (0 failed). |
| Texthooker (`pnpm --dir texthooker`) | `build`, `build:lib`, `check:types`, `check`, and `test` all passed (0 errors; 78 Vitest + Node tests). |
| Overlay Node tests | `node --test GSM_Overlay/tests/*.test.cjs` passed **357/357** (0 failed). |
| Web & script Node tests | `node --test tests/web/*.test.cjs` passed **19/19**; `node --test scripts/*.test.mjs` passed **42/42** (0 failed). |
| Isolated icon generator | `node --check scripts/generate_icons.js` passed; running without `scripts/icon-tools/node_modules` fails cleanly with the `npm --prefix scripts/icon-tools install` hint. |
