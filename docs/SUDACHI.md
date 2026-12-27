# Shared Japanese dictionary

All GSM Japanese analysis uses the shared Rust Sudachi service: Python Anki
furigana, Whisper reading comparison, new-line word statistics, overlay readings,
controller word selection, local vocabulary matching, and compiled user dictionaries.
MeCab selections migrate to Sudachi. The statistics feature flag controls recording
statistics; it no longer chooses the tokenizer for other features.

In the desktop sidebar, open **Find**, search for `Sudachi` and choose the overlay
tokenization result. In **Tokenizer**, select Small, Core, or Full and choose
**Download / Retry Japanese dictionary**. This dictionary splits Japanese into
words. For word definitions in the reader, use **Dictionary** in the sidebar.
Downloads happen only after this runtime setup action. Ordinary analysis and status
requests never download dictionaries. Failed downloads, invalid dictionaries, or an
unavailable service expose setup/retry errors; they never produce substitute tokens.
The Python backend requires the shared GSM service to be running.

The native desktop hosts Sudachi and its local vocabulary database. The input
helper forwards existing WebSocket requests over its private process pipes.
Standalone overlay builds host the same service in the helper itself.
The desktop releases loaded dictionaries after five minutes without requests,
including when the last client disconnects. The next request loads them on demand.

The service persists the chosen edition under `sudachi/selection.txt` in GSM's data
directory. Existing Python/overlay dictionary preferences seed the first selection.
Small is the default for a fresh profile.
Subsequent clients reuse that choice; only explicit setup changes it. Dictionary
archives have pinned SHA-256 checksums and extraction uses a temporary file. Retry
can replace an unreadable system dictionary without removing user CSVs or vocabulary.
`GSM_SUDACHI_DATA_PATH` and `GSM_SUDACHI_USER_DICTS_PATH` support relocated data roots.

Compatibility is intentionally pinned to sudachi.rs **0.6.10** and SudachiDict
**20260116 (V0)**. The [upstream compatibility documentation](https://github.com/WorksApplications/SudachiDict/blob/develop/README.md)
states that releases from 202610 use V1 and require engine 0.7 or newer. Do not
switch the download to “latest.” Update the engine, release and all three checksums
together. User dictionary compilation caches include the system dictionary identity,
so editions/formats never share a compiled user binary. Original CSVs are retained;
compilation errors on manual user CSVs are reported instead of silently omitting
entries. When the active game has linked VNDB/AniList character metadata, GSM
automatically maintains a single managed `gsm-characters.csv` for that game
(clearing it when switching to a game without character data) and calibrates its
entries against the active system dictionary so common words, non-nouns, and
already-accurate readings are preserved. Set `GSM_ENABLE_SUDACHI_USER_DICT=0`
to disable automatic character dictionary syncing.

No migration resets `game_lines.tokenized`, word IDs, saved readings, occurrences,
Anki links, or vocabulary snapshots. Completed lines bypass analysis entirely.
Unprocessed lines stay pending if the dictionary is unavailable and can be retried
by normal backfill after setup. Historical records are not automatically retokenized.

Desktop staging excludes the MeCab package and bridge. Python package discovery,
package-data exclusions, and the source manifest exclude MeCab binaries/dictionaries
from wheels and source distributions. No Sudachi dictionary is bundled either.
Wheel smoke checks reject either dictionary payload.

Offline validation:

```powershell
node --test scripts/native-package-policy.test.mjs GSM_Overlay/tests/gamepad_tokenization.test.cjs
cargo test --offline --workspace --manifest-path GSM_Overlay/input_server/Cargo.toml
node GSM_Overlay/tests/sudachi-migration-smoke.cjs GSM_Overlay/input_server/target/release/gsm_overlay_server.exe
```

The service smoke test uses an empty temporary cache and does not install a dictionary.
Tests requiring a real dictionary remain opt-in; do not download one for validation.
