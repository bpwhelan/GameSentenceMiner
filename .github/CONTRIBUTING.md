# Contributing to GameSentenceMiner

GSM uses a Tauri/Rust desktop, a React frontend, and native Rust services.
Start with [the repository map](../docs/AI_AGENT_MAP.md).

## Quick start

Install Node.js compatible with package.json, stable Rust, and the
[Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/).
From the repository root, run `npm ci`, then `npm run dev`.

Tauri starts the frontend server and watches native changes. Frontend edits use
hot reload. Use `npm start` for a stable app you can rebuild and gracefully
restart while it is running. Existing user profiles are reused unless you pass
an explicit --profile path; use a separate profile for isolated experiments.

## Verification

Default to headless checks appropriate to your change:

- `npm run check:desktop` and `npm run test:desktop` for Rust changes.
- `npm run test:ts` and `npm run i18n:check` for frontend/shared changes.
- Reserve live desktop GUI smoke tests (`npm run test:native`, `scripts/test-native-desktop.mjs`, `scripts/test-native-services.mjs`, `scripts/test-ocr-hotkeys.mjs`) for changes that headless tests cannot cover. Interactive scenarios that open visible windows, steal focus, or inject keys are gated locally behind `--allow-interactive` / `GSM_ALLOW_INTERACTIVE_TESTS=1` (use `--headless-only` for non-interactive scenarios or run `.github/workflows/desktop_smoke.yml` in CI for full GUI verification).

Follow [AGENTS.md](../AGENTS.md) for localization, vendor source ownership and
[restart handoff](../docs/AGENT_RESTART.md). Regenerate Yomitan, Jiten Reader
and Hachidori from their sources when changing a bundled extension.
