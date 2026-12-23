# GSM downloads

GSM uses existing installed files and the shared data directory's `downloads/v1` cache first. A missing asset is fetched from Cloudflare R2 (`https://r2.gamesentenceminer.com/downloads/v1`), then the GitHub `gsm-assets-v1` release (`https://github.com/bpwhelan/GameSentenceMiner/releases/download/gsm-assets-v1`), then its original URL when one is available. The Rust downloader checks the length and any pinned SHA-256 before replacing a file. Desktop updates still use Tauri's signature verification for each source.

## Manifests

- `assets.json` pins the VOCR graphs, Yomitan fonts, and optional desktop icons (`gsm_downloads::ensure_asset`). For a new or changed asset, update its source path, SHA-256, size, and immutable origin. Native packaging reads the same catalog to exclude those files from the installer.
- `external-assets.json` registers additional runtime and build downloads. The publisher uses the same keys as `gsm_downloads::sources()`. Pinned files use `<sha256>-<name>`. Allowed unpinned HTTPS origins use `origin-<sha256(url)>-<name>`.

| Category | How clients fetch these files |
| --- | --- |
| `runtime` | R2, GitHub, then the origin. Includes the three Sudachi dictionary editions, each checked against its pinned archive digest. |
| `runtime-direct` | Wine bridge servers and web fonts use their original URLs. The mirror job also keeps copies. |
| `build` | Build tools use upstream URLs and pinned hashes. CI also backs up the files on both mirrors. |

## What gets uploaded

The publisher compares the desired keys with both inventories. Unchanged objects stay in place. It can repair a missing copy from the other mirror, a local source or the original URL. For pinned content, changing the bytes requires updating the digest. If an unpinned URL changes in place, the mirror key stays the same. Use a versioned URL or add a pin in both the caller and the manifest.

- **Shared downloads** live in R2 `downloads/v1/` and GitHub `gsm-assets-v1`. The publisher includes the two catalogs and, with `--sync-obs`, both Windows ZIPs from the [OBS release policy](../../resources/assets/obs-release-policy.json). Keep the two pinned OBS catalog entries together for [first installation](../../docs/OBS_UPDATES.md#choosing-the-release).
- **Desktop releases** live on their original GitHub release pages. After discovery, the app can fetch the signed updater and Agent archive from R2. Only the latest stable and latest beta need these R2 copies. Electron 2026.11.0 predates the native updater and continues using its original downloads. No release folders, portable builds, feeds or changelogs are mirrored.
- **Older installations** first use their cache, then try the exact URLs they were built with. A newer file cannot satisfy a different pinned digest or Tauri signature. Preserve the original release URLs and direct R2 paths. If all exact sources disappear, the user must update GSM.

## Publishing and recovery

Run the following preview with `R2_STORAGE`, `rclone` and either `GH_TOKEN` or an authenticated `gh` CLI.

```sh
node scripts/publish-download-assets.mjs --dry-run --require-both --sync-obs --sync-current --prune
```

The report lists missing copies and the exact keys to retire. Replace `--dry-run` with `--publish` to apply it. Add `--verify-hashes` to fetch and hash current files, including in a dry run. This can transfer several gigabytes. A local `--dry-run` without credentials checks manifests and available files offline.

The release job stages the catalog and the candidate's R2 payloads using `--release-dir` before publishing on GitHub. Only after publication does it refresh the two channel heads and retire obsolete copies. Pruning requires the full catalog, both release channels and both mirrors. It targets recognized desktop payloads and replaced catalog filenames, including OBS. Unrelated keys and original releases are outside its scope.

**Mirror GitHub and R2 artifacts** shares the publication queue. It runs on relevant pushes, release events and a weekly schedule with hash checks. For recovery, run it manually with `dry_run` enabled, then disable that option to apply the preview. A published release can be repaired without rebuilding or signing it again.
