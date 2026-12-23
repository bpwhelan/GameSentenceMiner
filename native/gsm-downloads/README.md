# GSM downloads

GSM uses existing installed files and the shared data directory's `downloads/v1` cache first. A missing asset is fetched from Cloudflare R2 (`https://r2.gamesentenceminer.com/downloads/v1`), then the GitHub `gsm-assets-v1` release (`https://github.com/bpwhelan/GameSentenceMiner/releases/download/gsm-assets-v1`), then its original URL when one is available. The Rust downloader checks the length and any pinned SHA-256 before replacing a file. Desktop updates still use Tauri's signature verification for each source.

## Manifests

- `assets.json` pins the VOCR graphs, Yomitan fonts, and optional desktop icons (`gsm_downloads::ensure_asset`). For a new or changed asset, update its source path, SHA-256, size, and optional immutable origin. Native packaging reads the same catalog to exclude those files from the installer.
- `external-assets.json` registers additional runtime and build downloads. The publisher uses the same keys as `gsm_downloads::sources()`. Pinned files use `<sha256>-<name>`. Allowed unpinned HTTPS origins use `origin-<sha256(url)>-<name>`.

| Category | How clients fetch these files |
| --- | --- |
| `runtime` | R2, GitHub, then the origin. Includes the three Sudachi dictionary editions, each checked against its pinned archive digest. |
| `runtime-direct` | Wine bridge servers and web fonts use their original URLs. The mirror job also keeps copies. |
| `build` | Build tools use upstream URLs and pinned hashes. CI also backs up the files on both mirrors. |

The weekly check compares existing mirror objects and checks available pins. If the bytes at an unpinned URL change in place, the mirror key stays the same. Use a versioned URL or a new pin in both the caller and the manifest to roll out changed bytes. Update discovery still uses GitHub. The updater can download the signed installer from either mirror after discovery.

## Publishing & Mirroring

Run `node scripts/publish-download-assets.mjs --dry-run` to validate manifests and local files. Add `--require-both` for a live inventory comparison using both credentials. Add `--verify-hashes` to download and hash existing objects under `downloads/v1` and `gsm-assets-v1` even in dry-run mode. For files missing on both mirrors this also stages and verifies the source without uploading. This can transfer several gigabytes.

Use `--publish` to mirror to both R2 (requires `R2_STORAGE` and `rclone`) and GitHub `gsm-assets-v1` (requires `GH_TOKEN` or authenticated `gh` CLI). Pass `--require-both` to fail loudly if either target is unconfigured. Credentials are used only in memory during publication.

Supported workflows:
- **Shared & external assets**: `node scripts/publish-download-assets.mjs --publish --require-both --reconcile` mirrors all `assets.json` + `external-assets.json` entries to both R2 `downloads/v1/` and GitHub `gsm-assets-v1`, and reconciles drift in both directions.
- **Managed OBS**: The mirror workflow adds `--sync-obs` when syncing external assets. This checks the [OBS policy](../../resources/assets/obs-release-policy.json) and mirrors both official Windows ZIPs with their upstream SHA-256 digests. The catalog also keeps a pinned [first-install fallback](../../docs/OBS_UPDATES.md#choosing-the-release) available. Update both `obs/windows-*` entries together when changing the fallback.
- **Release directory (`--release-dir`)**: mirrors every release asset to R2 `releases/v<version>/` (plus `releases/latest/` for stable releases) and mirrors content-addressed updater & Agent runtime objects to R2 `downloads/v1/` and GitHub `gsm-assets-v1`.
- **Existing GitHub releases (`--sync-release <tag>` / `--sync-releases [limit]`)**: backfills or reconciles every asset of published GitHub releases to R2 and content-addressed mirrors.
- **Custom asset (`--asset URL LOCAL_FILE SHA256|-`)**: stages an explicit upstream asset using `-` only for an unpinned legacy caller.

## Release order and recovery

The mirror workflow runs on relevant pushes to `main`, publication events, weekly reconciliation of ten recent releases, and manual dispatch. It shares the `mirror-artifacts` queue with the native publish job.

1. The release job checks both mirrors are configured. It uses `--downloads-only` to stage the shared files, Agent runtime and signed update downloads before publishing GitHub assets. An abandoned draft leaves no versioned R2 files that can conflict with a rebuilt candidate.
2. After publication, the job copies the named release files to R2. Only the confirmed GitHub latest stable version advances `releases/latest/`. The uploader sends payloads before the update feeds.
3. If the second step fails, GitHub can already be live. Run **Mirror GitHub and R2 artifacts** with `sync_release_tag` set to the published tag. Start with `dry_run` enabled to see which objects need backfilling. Use the original tag without rebuilding or re-signing the release.

The shared GitHub release has a 950-asset safety cap. At capacity, new releases stop before publication if any required download or updater copy is missing. Backfills can skip optional updater copies with a warning. Review the mirror summary for skipped objects and plan a new catalog before the cap is reached.
