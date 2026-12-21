# GSM downloads

GSM uses existing installed files and the shared data directory's `downloads/v1` cache first. A missing asset is fetched from Cloudflare R2 (`https://r2.gamesentenceminer.com/downloads/v1`), then the GitHub `gsm-assets-v1` release (`https://github.com/bpwhelan/GameSentenceMiner/releases/download/gsm-assets-v1`), then its original URL when one is available. The Rust downloader checks the length and any pinned SHA-256 before replacing a file. Desktop updates still use Tauri's signature verification for each source.

## Manifests

- `assets.json` pins the VOCR graphs, Yomitan fonts, and optional desktop icons (`gsm_downloads::ensure_asset`). For a new or changed asset, update its source path, SHA-256, size, and optional immutable origin. Native packaging reads the same catalog to exclude those files from the installer.
- `external-assets.json` registers every external runtime and build download URL (OCR models, OneOCR fallback, ScreenAI runtimes, FFmpeg bundles, DirectLiveCaptions, texthook engines, Sudachi dictionaries, Frida servers/devkits, ONNX Runtime, and macOS TFLite) so every asset is automatically mirrored to both Cloudflare R2 (`downloads/v1/`) and GitHub (`gsm-assets-v1`) using exact `gsm_downloads::sources()` mirror keys (`<sha256>-<name>` for pinned hashes, `origin-<sha256(url)>-<name>` for unpinned allowed HTTPS origins).

## Publishing & Mirroring

From the checkout, run `node scripts/publish-download-assets.mjs --dry-run` to validate all manifests, local files, and mirror keys without secrets or network mutations.

Use `--publish` to mirror to both R2 (requires `R2_STORAGE` and `rclone`) and GitHub `gsm-assets-v1` (requires `GH_TOKEN` or authenticated `gh` CLI). Pass `--require-both` to fail loudly if either target is unconfigured. Credentials are used only in memory during publication.

Supported workflows:
- **Shared & external assets**: `node scripts/publish-download-assets.mjs --publish --require-both --reconcile` mirrors all `assets.json` + `external-assets.json` entries to both R2 `downloads/v1/` and GitHub `gsm-assets-v1`, and reconciles drift in both directions.
- **Release directory (`--release-dir`)**: mirrors every release asset to R2 `releases/v<version>/` (plus `releases/latest/` for stable releases) and mirrors content-addressed updater & Agent runtime objects to R2 `downloads/v1/` and GitHub `gsm-assets-v1`.
- **Existing GitHub releases (`--sync-release <tag>` / `--sync-releases [limit]`)**: backfills or reconciles every asset of published GitHub releases to R2 and content-addressed mirrors.
- **Custom asset (`--asset URL LOCAL_FILE SHA256|-`)**: stages an explicit upstream asset using `-` only for an unpinned legacy caller.

Automated synchronization runs via `.github/workflows/mirror_artifacts.yml` (on `main` pushes touching download manifests/URLs, on `release: published`, on a weekly schedule with full hash verification, and via `workflow_dispatch`) as well as during `.github/workflows/native_desktop.yml` `publish` and `attach` jobs.
