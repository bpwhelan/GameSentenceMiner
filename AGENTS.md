# Repository Instructions

The desktop entry point is in `src-tauri/`. Edit backend features in the Rust workspace under `native/` and the React UI in `electron-src/renderer/`. Web templates, models and mining field translations live under `resources/`. Run `npm run test:desktop` and `npm run test:ts` for the respective suites.

## Agent Restart Workflow

- After completing and checking changes the user wants to try, use `npm run agent:restart -- --handoff --reason "Brief description of the changes"` to request a clean restart with a desktop warning, then hand off without waiting for GSM to relaunch. The user can choose **Restart Now** or **Cancel Restart**; otherwise GSM restarts when the countdown ends.
- Add `--build` for Tauri or renderer changes unless the desktop app and renderer have already been built. Complete any separate overlay/vendor/native build workflow first.
- When changing the restart warning or its control code, the already-running app still uses the old implementation. Build the changes and hand off for a normal app relaunch; use the agent restart warning after the new implementation is running.
- Use `npm run agent:status` to check availability. GSM must have been launched once with restart support using `npm start`; `npm run dev` manages its own restart loop.
- With `--handoff`, the command returns once the running app accepts the request and displays the warning. Without it, the command waits for the new app and backend to be ready. Treat a nonzero exit as a failure; do not report success or use broad process-name kills as a fallback.
- See `docs/AGENT_RESTART.md` for timing options, startup behavior, and troubleshooting.

## Yomitan and Jiten Reader Edit Workflow

- Keep the released Yomitan extension in `vendor/yomitan/` byte-for-byte identical to its published Chrome ZIP. Keep GSM behavior in `GSM_Overlay/integrations/yomitan/`.
- Run `npm run build:yomitan` to assemble the extension at `GSM_Overlay/yomitan/`. To update the pinned release, run `node scripts/sync-yomitan.mjs <upstream-version>`. See [the integration and verification guide](GSM_Overlay/yomitan_update_instructions.md).
- Keep `vendor/jiten-reader/` byte-for-byte identical to the released Jiten Reader Chromium ZIP. Edit GSM behavior in `GSM_Overlay/integrations/jiten-reader/` and run `npm run build:jiten-reader` to assemble `GSM_Overlay/jiten.reader/`. Use `node scripts/sync-jiten-reader.mjs <upstream-version>` for updates. See [the Jiten Reader guide](GSM_Overlay/JITEN_REQUESTS.md#updating-the-bundled-reader).

## Hachidori Integration Workflow

- Treat `GSM_Overlay/hachidori/` as generated vendor output. Keep GSM logic in `GSM_Overlay/integrations/hachidori/` and shared modules in `GSM_Overlay/`.
- Regenerate local integration edits with `node scripts/hachidori-integration.mjs`.
- Import upstream updates with `node scripts/sync-hachidori.mjs <clean-upstream-checkout>`. The sync applies and validates GSM hooks automatically.
- Keep upstream touch points in `scripts/hachidori-integration.mjs`; fail if an anchor changes instead of silently skipping a hook.
- See `GSM_Overlay/HACHIDORI_BRIDGE.md` for the API, ownership, and validation commands.

## Localization (i18n)
- Supported locales are `en`, `ja`, `ukr`, `zh`, `ko`, and `es`. Whenever you add or change user-facing strings, update **all 6 locales** — never leave any locale out.
- All user-facing strings in desktop React components must use `t("key")` from `useTranslation()` (or `useNamespace("ns")` for strict namespace-scoped typing). Never hardcode English text in JSX.
- Renderer locale files live in per-namespace JSON files under `electron-src/renderer/src/i18n/locales/<locale>/<namespace>.json` (new namespaces must also be exported in `electron-src/renderer/src/i18n/en.ts`).
- Mining field translations live in `resources/locales/{en_us,ja_jp,ukr_ua,zh_cn,ko_kr,es_es}.json`.
- Native Tauri tray and menu translations live in `src-tauri/locales/{en,ja,ukr,zh,ko,es}.json`.
- GSM Overlay translations live in `GSM_Overlay/locales/{en,ja,ukr,zh,ko,es}.json`; run `npm run sync:overlay-i18n` after editing them to regenerate `GSM_Overlay/locales/bundle.js`.
- Use `{variable}` interpolation for dynamic values (`t("key", { name: value })`) and `intlLocale(locale)` from `i18n` for `Intl` / `.toLocaleString()` formatting.
- For module-scope constants (outside React components), store i18n key strings in a `labelKey` field or key-map object, then translate at render time with `t(item.labelKey)`.
- Run `npm run i18n:check` (and `npm run test:ts` / `npm run test:desktop`) to verify full key parity, placeholder parity, and static key references across all 6 locales.
- See `docs/LOCALIZATION.md` for the full guide, key naming conventions, and code patterns.

## Tooltips & UI Guidelines
- Do NOT add `data-tip` or `title` tooltips to obvious/self-explanatory buttons or controls (including titlebar/window controls, icon links like GitHub/Discord/Support, navigation buttons, or standard labeled actions). Use `aria-label` alone when an icon-only button only needs an accessible name.
- Reserve tooltips strictly for genuinely ambiguous, non-obvious, or complex settings and behaviors where extra explanation actually helps the user.
