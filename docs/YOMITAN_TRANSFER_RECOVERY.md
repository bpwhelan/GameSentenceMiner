# Yomitan transfer recovery

## Status

Work is on `fix/yomitan-transfer-recovery`, based on `v2026.11.2-beta.3`.

1. **Legacy Yomitan IndexedDB transfer (real profile)**:
   - The preserved snapshot contained 17,429 batches. An earlier attempt hit `QuotaExceededError: Failed to PutOrAdd in database because not enough space for domain` after 17,404 checkpoints while `IndexedDB.sqlite3` was ~11.3 GB.
   - A subsequent run with the chunked importer (`PID 452395`) completed the remaining batches and wrote the completion marker at `/home/someone/.config/gsm_overlay/portable-dictionaries/gsm-yomitan-legacy-transfer.json` (`8,004,292` records).
   - Direct read-only SQLite inspection of `/home/someone/.config/gsm_overlay/tauri-webview/databases/indexeddb/v1/gsm-yomitan_localhost_0/6AB47D70854A8C690A0C2035BE903F3D812CBAB06F9E442E9B10AD70B1ACD446/IndexedDB.sqlite3` confirmed all `17,429` batch checkpoints and `0` remaining `/chunk/` or `/left`/`/right` partial checkpoints (`4,205,562` `terms`, `27,693` `kanji`, `1,052` `tagMeta`, `28` `dictionaries`, `3,750,043` `termMeta`, `19,084` `media`).

2. **`Unknown resource` on launch**:
   - Launching a direct `cargo build` executable without first building the frontend (`npm run build`) skipped mounting `"renderer"` in `src-tauri/src/main.rs` because `dist/renderer` did not exist. Navigating the hub window to `gsm://localhost/renderer/index.html` then served `404 Unknown resource` from `src-tauri/src/assets.rs`.
   - Added `Assets::is_mounted` in `src-tauri/src/assets.rs` and an explicit check in `desktop_renderer_url` (`src-tauri/src/app_lifecycle.rs`) so missing renderer assets fail with an actionable error instead of rendering `Unknown resource`.
   - Built the desktop app and frontend properly with `npm run build:tauri`, which generates `dist/renderer`, compiles `gsm_overlay_server`, `gsm-replay`, `gsm-agent-host`, and `gsm-desktop`, and updates `src-tauri/target/desktop-runs/`.

## Changes

- `src-tauri/preloads/legacy_import.mjs` & `src-tauri/preloads/legacy_import.test.mjs`:
  - Binary-containing batches import in chunks of 32 records with `Promise.allSettled`, per-chunk durable checkpoints, recursive transaction bisection on abort (`commitDecodedChunk`), and cleanup of partial/split checkpoints.
  - Reports `navigator.storage` availability (`supported`, `isSecureContext`, `persisted`, `usage`, `quota`, and any errors). On Linux WebKitGTK (`gsm-yomitan://localhost`), `isSecureContext` is `true` while `navigator.storage` is `undefined` (`supported: false`).
- `src-tauri/src/dictionary_host.rs`:
  - Preserves `storage` metadata on both `complete` and `failed` transfer states and reports `Yomitan IndexedDB storage estimate` plus interrupted record counts and poll errors.
- `src-tauri/src/assets.rs` & `src-tauri/src/app_lifecycle.rs`:
  - Added `Assets::is_mounted` with unit coverage and guarded `desktop_renderer_url` when `"renderer"` is not mounted.

## Verification

Verified on Linux Mint with `rustc 1.100.1` and Node `v26.13.1`:

```sh
node --test src-tauri/preloads/legacy_import.test.mjs
npm run test:desktop
npm run build:tauri
node scripts/test-native-transfer.mjs
node scripts/test-native-desktop.mjs windows
```

- `node --test src-tauri/preloads/legacy_import.test.mjs`: 1/1 passed.
- `npm run test:desktop`: 313 passed, 0 failed, 6 ignored (plus `assets::tests` 2/2 passed after the guard edit).
- `npm run build:tauri`: succeeded cleanly (built `dist/renderer`, native helpers, and `gsm-desktop`).
- `node scripts/test-native-transfer.mjs`: passed end-to-end import + fresh-process reopen, logging `Yomitan IndexedDB storage estimate: {"isSecureContext":true,"supported":false}`.
- `node scripts/test-native-desktop.mjs windows`: passed (`PASS native windows/run`).
