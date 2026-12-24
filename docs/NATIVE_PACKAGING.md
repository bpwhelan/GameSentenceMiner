# Native desktop package ownership

`npm run app:dist` builds the renderer and native helpers, stages resources, and
produces the Tauri installer and portable archive. `npm run app:dist:signed`
additionally creates signed updater artifacts. These commands package native
desktop resources and leave publication to the release workflow.

Tauri packages exclude the Qt host wheel, `pyproject.toml`, `uv.lock` and
`.python-version`. See [Electron to Tauri first install](ELECTRON_TO_TAURI.md)
for the Windows installer handoff and data recovery steps.

Build reporting, asset collection and local package smoke tests resolve Cargo's
`target_directory`, including `.cargo/config.toml` and `CARGO_TARGET_DIR`
overrides. Bundles are under `<target_directory>/release/bundle`. Collected
installers and portable ZIPs are written to `dist/native-release/<platform>-<arch>`.

## Configure Windows signing

Stable Windows releases and signed trials use **two sequential SignPath requests**
per run. The portable ZIP shares the installer's signed binaries.

1. In the **GameSentenceMiner** project in SignPath, add an artifact configuration
   with the exact slug `Sign_Tauri_Components`. Paste
   [Sign_Tauri_Components.xml](../.github/signpath/Sign_Tauri_Components.xml).
   Keep `${version}` as written. The workflow passes the stable release version
   to the required `version` parameter. The configuration restricts signing to
   13 paths with that product version and the product name `GameSentenceMiner`.
2. Allow the new configuration under the existing `release-signing` policy
   and GitHub trusted build if your SignPath permissions restrict configurations.
   Keep the same certificate, approval rules, submitter and `SIGNPATH_APITOKEN`.
   Keep `Sign_Tauri_Exe` unchanged for setup. Leave `Sign_Tauri_Unpacked`
   available for older workflow revisions.
3. Run **Release native desktop (artifacts only)** with **win32-x64** for an
   unsigned rehearsal. The two GitHub artifacts below can be downloaded as
   samples. This run requires no signing credentials and submits no requests.
   Check that no build tools or security software have removed or flagged a
   component. Investigate any detections before approving a release.
4. Run a signed trial. Check the commit, version and files for each request
   before approving. The second request appears after the verified components
   have been repackaged. A separate publication run requests two fresh approvals.

Each request has a 30-minute wait configured. The SignPath action checks less
often as time passes, so GitHub can take several minutes to reflect approval.
If a job times out, leave its request unapproved. Start a new trial and match
the commit and GitHub run to the new request before approving.

| Order | SignPath configuration | GitHub Actions input | Contents |
| --- | --- | --- | --- |
| 1 | `Sign_Tauri_Components` | `native-unsigned-components` | Desktop, replay, ScreenAI, audio, two speech workers, x64 and x86 hook pairs, Agent host, migration helper and NSIS uninstaller |
| 2 | `Sign_Tauri_Exe` | `native-unsigned-installer` | `GameSentenceMiner-Setup-<version>.exe` |

The first NSIS pass uses [`!uninstfinalize`](https://nsis.sourceforge.io/Signing_an_Uninstaller_externally)
to capture `uninstall.exe`. Only the component copies receive Windows SDK
version resources. The desktop and uninstaller already carry their metadata.
The Microsoft-signed ONNX DLL stays pinned to its original SHA-256 and is
excluded from SignPath, as are third-party NSIS plugins.

After approval, the Windows runner verifies each returned file's product,
version, Authenticode signature, publisher and timestamp. It creates the
downloadable Agent ZIP and manifest again from the signed host. The second
pass uses a separate target directory and [`tauri bundle --no-binary-patching`](https://v2.tauri.app/release/tauri-bundler/v2.10.0/)
with `--no-sign` to preserve the signed executable. Windows uses only NSIS
and the generic `windows-x86_64` updater target. Revisit this flag if adding MSI.

Before requesting the second approval, CI extracts setup, the portable ZIP and
the Agent archive with 7-Zip and compares the packaged files byte for byte with
their verified inputs. It repeats the setup check after signing, then signs
the final bytes for the Tauri updater. The migration test checks the installed files,
including `uninstall.exe`. The artifacts-only rehearsal runs the same packaging
and extraction checks with unsigned components.

## Run a signed release trial

In **Actions → Release native desktop → Run workflow**, select the candidate
branch and leave **mode** on **trial**. To exercise unpublished workflow changes
before merging them, run the trial on a branch other than `main`. A push to
`main` can separately trigger beta publication and automatic mirror updates.

The trial uses the stable version from `package.json`, all three platforms and
the full release checks. It submits **real signing requests** under the
`release-signing` policy. Follow the [Windows signing steps](#configure-windows-signing).
Apple signing and notarization run when configured. An ad-hoc macOS build
does not demonstrate that notarization works.

Windows signs the final installer for the Tauri updater. The installed Electron 2026.11.0
client tests this installer against a local update feed. A final read-only job
validates the merged manifests and previews the GitHub and R2 changes. It also
checks the hashes of existing downloads and fetches missing sources. This job
cannot confirm write access or public update discovery.

Download `native-release-<platform>` and `signed-trial-metadata` from the run
for 14 days. No tag, draft, public release or mirror object is created. The trial
feeds reference future release URLs, so first-use downloads specific to the
candidate, such as Agent, may still be unavailable. Run **publish** explicitly
to rebuild, sign, verify and publish. The **force_rebuild** flag applies only
to publication. **Release native desktop (artifacts only)** still provides
unsigned SignPath inputs without submitting signing requests.

## Desktop CI

- **Development checks** run on desktop pull requests and pushes to `main`.
  A Linux job builds the renderer and runs the full Vitest suite. Renderer-only
  changes finish there. Changes to Rust, shared code, packaging or
  resources also run the Rust workspace tests on Linux, Windows and Apple Silicon.
  A new commit cancels the superseded development run.
- **Preview and release builds** share the same renderer artifact across Windows
  x64, Linux x64 and macOS on Apple silicon. Intel Mac builds are disabled
  until explicitly requested. The former attachment workflow is archived in
  [`.github/disabled/`](../.github/disabled/dev_release_intel_mac.yml).
  The `version` job uses a shallow checkout and reads remote tag names when
  calculating a prerelease version. It resolves the requested ref once. The
  renderer, native builds, tests, prerelease metadata and new release tag all
  use that commit, even if the branch advances during the run.
  The frontend checks reuse the uploaded renderer and run alongside native builds.
  Each platform stages its native helpers (reusing content-hashed caches for
  ScreenAI, `gsm-agent-host`, `gsm-replay`, and Windows C++/Rust helpers; the
  input/Sudachi server runs in-process inside `gsm-desktop`) and builds the
  shipping desktop once. Unsigned previews can
  target one platform or all three.
  - **Dev beta releases (`dev_release_exe.yml`)** skip pushes confined to
    `docs/` and top-level Markdown. Other pushes to `main` cancel
    superseded in-progress pushes, skip duplicate Rust/frontend unit checks
    already run by **Desktop development checks**, and publish after all three
    packages pass. Manual dispatches can use `portable_only` for artifact-only ZIPs.
  - **Stable releases (`release_exe.yml`)** always run full frontend and
    three-OS Rust workspace unit tests and require all three platforms before
    publication. Cargo tests the standalone Agent separately so its Frida build
    cannot supply SQLite to the desktop test binary.
  - **Windows upgrade verification** runs directly on the `win32-x64` build job
    immediately after uploading the final signed installer, exercising the
    Electron 2026.11.0 handoff in parallel with Linux and macOS. Stable builds
    compress the portable ZIP once, after SignPath returns the signed files.
  - **Download mirrors** share a single writer queue. Both mirrors store
    [shared downloads](../native/gsm-downloads/README.md). R2 also retains the
    latest stable and beta updater and Agent files. GitHub hosts the full releases.
- **Rust caching** uses a pinned toolchain and `Swatinem/rust-cache@v2` scoped
  by OS, architecture, and Cargo profile (`test` or `release`), preserving
  compiled dependencies, proc-macros, and build-script outputs while stripping
  workspace binaries and Tauri bundle directories before saving. Release builds
  use `codegen-units = 16` with `lto = "thin"` so LLVM optimizes `gsm-desktop`
  in parallel across runner cores.
- **Desktop GUI smoke tests** run on demand from Actions. Select “Desktop GUI smoke tests”,
  enter the numeric run ID of a preview or release with `native-release-*` artifacts,
  and choose one platform or all three. The runner extracts the uploaded package and
  uses the tests from its source commit. Reruns reuse the same artifact during its
  14-day retention period. Development checks and releases run independently.
  **Build and test macOS installers** builds a fresh DMG for Apple silicon
  and runs those checks in one workflow. It can also verify a notarized
  candidate. See the [Mac release checklist](DESKTOP_READER.md#checking-a-mac-release-from-another-os).
- **Overlay latency** is recorded during the dictionary reopen smoke test.
  To check the five-sample median against the 500 ms budget on a controlled
  machine, set `GSM_BENCHMARK_WARM_ACTIVATION=1` before running
  `node scripts/test-native-desktop.mjs yomitan` (on Linux, use
  `bash scripts/test-native-linux.sh yomitan`).

## Repeatable pre-release checks on Windows

Run these commands from the repository root in PowerShell with the development
dependencies installed. Use a debug build for the loopback update test. Point
`GSM_SMOKE_FFMPEG_DIR` at the directory containing FFmpeg and ffprobe with
AVIF support if they are installed elsewhere.

```powershell
npm run build:tauri -- --debug
node scripts/mock-update-server.mjs --smoke --size-mb=2
npm run test:native -- settings database database-recovery vocabulary workspace
npm run test:native -- transfer transfer-hachidori transfer-browser-yomitan transfer-browser-hachidori
$env:GSM_SMOKE_FFMPEG_DIR = Join-Path $env:APPDATA 'GameSentenceMiner\ffmpeg'
npm run test:native -- card-review mining-review phone-review phone-review-text phone-review-silence longplay
```

The updater test interrupts a signed dummy download halfway through, retries
it and requests the same version again. It expects exactly two payload requests
and never installs the payload. The transfer tests use synthetic libraries.
The mining review test closes GSM with two reviews pending, moves the original
fixture clips, then reopens GSM and checks the edits against a mock Anki server.
On failure, use the evidence path printed by the smoke runner.

For packaged builds, [run a signed trial](#run-a-signed-release-trial) and
select its Windows, Linux and macOS artifacts in **Desktop GUI smoke tests**.

### Optional checks for previously reported regressions

- **Linux / Wayland replay** ([#621](https://github.com/bpwhelan/GameSentenceMiner/issues/621)).
  The old Python probe could mistake an audio source for a blank video.
  Tauri checks the whole scene. Desktop tests cover source ordering and
  simulate 361 seconds of visible output alongside a blank-scene control.
  To check a real OBS setup, place PipeWire audio first in the scene item
  list, keep a nonblank PipeWire capture visible, enable **Automatically
  Manage Replay Buffer** and use a 300-second buffer. Watch for an unexpected
  stop or restart around 5½ minutes. After six minutes, save a replay and
  check its video and audio.
- **Wrapped dialogue** ([#623](https://github.com/bpwhelan/GameSentenceMiner/issues/623)).
  Frontend CI checks the OneOCR fixture and Japanese lookup across rows.
  For an end-to-end check, mine a word from two rows of dialogue with a wide
  gap after punctuation on the first row. Check sentence order and matching
  audio in Anki.

## Development build storage

Cargo development builds and tests in this checkout use line-table debug
information for local crates, disable debug symbols for third-party
dependencies (`[profile.dev.package."*"] debug = false`), skip the incremental
compiler cache, and enable Cargo's automatic 7-day cache GC for `CARGO_HOME`.
All desktop and `native/gsm-*` crates share a root Cargo workspace (`Cargo.toml`)
and lockfile so dependency builds are not duplicated per crate.

To reclaim stale development artifacts and prune old `desktop-runs` snapshots,
run:

```powershell
npm run clean:rust -- --dry-run
npm run clean:rust
```

To centralize Cargo output across checkouts or put it on another drive, set the
`CARGO_TARGET_DIR` environment variable (and optionally `sccache` via
`~/.cargo/config.toml`). Helper builds and staging resolve Cargo's configured
target directory automatically, and `npm run build:tauri` automatically prunes
old launch snapshots in `src-tauri/target/desktop-runs`.

## Agent / Frida downloads

Current installers do not contain Frida or `gsm-agent-host`. Staging builds a
separate `gsm-agent-runtime-<platform>-<SHA-256>.zip` with the native helper and
its license notices, then includes only `native/agent-runtime.json` in the app.
Asset collection publishes that ZIP with the matching desktop release. Release
validation requires all three platform ZIPs and checks their hashes before the
release can be published. These changes supersede the historical Frida/Node
payload measurements below.

Starting Agent for the first time downloads, verifies and extracts the pinned
runtime into `<shared data>/texthook/frida/<Frida version>/<platform>/<SHA-256>`.
Later sessions verify and reuse that copy without a network request. Profiles
share it with the normal/relocated installation, alongside Luna and Textractor.
Only a changed runtime payload requires a new download. Existing detached
sessions retain their executable. Ordinary native Luna/Textractor sessions,
status checks, reconnects and Stop do not trigger a download; Wine PID discovery
uses the same runtime as Agent. Wine's Windows Frida server also uses shared data.

The installer pins both archive and extracted-file hashes. Failed downloads or
extractions never activate a partial runtime, concurrent profiles serialize the
same installation, and corrupt caches are repaired on the next start. Stopping
Agent while a download is underway prevents a later attach.

Development builds prepare a local runtime ZIP and manifest, then exercise the
same installation/cache path on first use without downloading unpublished code.
The runtime is no longer copied into every immutable desktop build directory.

```powershell
node --test scripts/package-agent-runtime.test.mjs scripts/native-package-policy.test.mjs
cargo test --locked --manifest-path native/gsm-packages/Cargo.toml agent_runtime
```

## Windows x64 installer size, 2026-12-23

The local unsigned 2026.12.0 NSIS installer measured 35.09 MiB with 89.40 MiB
of staged resources. The published Electron 2026.11.0 installer was 312.34 MiB.
The Windows CI summary tracks the installer, executable, resources and renderer
against separate limits. Signing, toolchain versions and build inputs affect
the final size.

| Solid LZMA dictionary | Installer on the same test payload | Local packaging time |
| ---: | ---: | ---: |
| 8 MiB | 36.98 MiB | 59.5 s |
| 32 MiB | 35.77 MiB | 64.3 s |
| 64 MiB | 35.07 MiB | 65.9 s |

The three runs used the same staged files in parallel on one machine. The
64 MiB setting saves about 1.9 MiB at the cost of a larger decompression
buffer during installation. The build gives only the Tauri bundling process
a temporary `APPDATA` containing `src-tauri/nsis/nsisconf.nsh`. This loads the
setting before the first plugin is compressed and keeps the user's settings
intact. To check the resulting file, run `7z l <installer>` and look for solid
`LZMA:26`. The installed desktop's memory use is independent of this setting.

## Historical Windows x64 measurements, 2026-11-12

Measured against the original `GSM_2026.11.0_x64-setup.exe` in this checkout:

| Payload | Before | After |
| --- | ---: | ---: |
| NSIS installer / native Windows update download | 398.2 MiB | 127.1 MiB |
| Application resources | 1108.1 MiB | 431.2 MiB |
| Desktop executable | 158.2 MiB | 38.9 MiB |
| Renderer resources | 98.6 MiB | 2.6 MiB |

The installer is 68.1% smaller. The new portable ZIP is 180.4 MiB. The remaining
largest files are Frida (112.6 MiB uncompressed), Node (83.0 MiB), and offline
language/dictionary assets. Removing those requires replacing active services
or changing offline capabilities, rather than a packaging exclusion.

A subsequent current-release-only changelog pass reduced its payload from
7,798,867 to 288,684 bytes (five files: manifest, current notes and three images).
Total staged resources are now 424.0 MiB in 5,026 files. The table above records
the first optimization pass. The rebuilt installer is 120.4 MiB (126,274,913 bytes),
another 6.7 MiB smaller; its archive contains only the current notes and three images.

The final NSIS archive was extracted and all 5,069 application files matched
the staged files by SHA-256. Its executable matches the built executable except
for Tauri's expected three-byte NSIS bundle marker. Offline Japanese tokenization
also passed using the extracted MeCab files. Local evidence and hashes are saved
under `build/size-audit/`; those generated files are not committed or packaged.

## What is shipped

- Tauri owns windows, capture, native OCR, menus, clipboard and updates. Capture
  source identities include executable paths from Rust; game detection and
  preview matching no longer load `node-window-manager` or `extract-file-icon`.
- Rust runs the desktop services. The installer excludes Node, Electron, Python,
  Frida and npm dependency trees. React, Markdown rendering and xterm ship as
  part of the compiled renderer.
- The renderer is served through the `gsm:` resource protocol. Tauri's
  `frontendDist` points at a minimal host document so it does not embed a duplicate
  renderer and legacy asset tree in the executable. The remaining legacy OCR
  replacement editor is copied with only its stylesheet and shared script.
- The package includes the readers, ONNX Runtime, VAD models, default word
  frequency data and model notices. The five VOCR graphs, large Yomitan fonts,
  Sudachi dictionaries and optional icons download on demand.
- Only the installed release's notes and referenced images/animations are bundled
  for offline use. The packaged manifest contains only that release; historical
  notes and media stay in the source repository and published GitHub releases.
  Prerelease builds prefer exact-version notes, falling back to the matching base
  release. If neither exists, an empty manifest allows the viewer's online fallback.

## Checks and size limits

Staging writes `build/native-desktop/size-report.json` with totals and the largest
files. `scripts/native-package-policy.mjs` governs resource filtering and audits
the staged tree. The Windows build summary reports the four size limits and
measured values. The renderer is part of the resource total. Only portable
test builds carry the Agent ZIP, which is measured separately from that budget.

| Payload | Limit |
| --- | ---: |
| Renderer | 6 MiB |
| Windows resources | 112 MiB |
| Windows executable | 75 MiB |
| Windows NSIS installer before signing | 48 MiB |

```powershell
node --test scripts/native-paths.test.mjs scripts/native-package-policy.test.mjs scripts/download-mirror.test.mjs
node scripts/verify-native-package.mjs
node scripts/test-native-package.mjs
```

The package smoke test copies the release executable and application resources
outside the checkout. On macOS it runs the executable inside the shipped
`.app` with its own Info.plist, resources and frameworks. Use `node scripts/test-native-package.mjs --all`
to exercise the same scenarios as the full release workflow. On Linux,
`bash scripts/test-native-linux.sh package --all` provides Xvfb, the window
manager and the D-Bus session.

Unsigned rebuilds remove an earlier installer's signature, and collection removes
stale output signatures. Release publication still signs and verifies the final
bytes through the existing release workflow.
