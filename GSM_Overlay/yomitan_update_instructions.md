# Yomitan in GSM

`vendor/yomitan/` is the unpacked official Chrome release. The version, release URL, ZIP SHA-256 and unpacked tree digest are pinned in `vendor/yomitan-release.json`. A normal build works offline after installing dependencies.

GSM owns the adapters in `GSM_Overlay/integrations/yomitan/`. The builder installs each adapter at the module path used by upstream and keeps the released implementation next to it as `*.upstream.js`. This gives the gamepad, Home, Magpie and mining code access to Yomitan's scanner and popup inside the extension. The service worker wrapper follows the same pattern. The builder also combines GSM settings defaults, popup styles and settings templates with the release. Optional fonts still use GSM's downloadable asset catalog.

`npm run build:yomitan` assembles the unpacked extension at `GSM_Overlay/yomitan/`. Setup, application builds and native packaging run this automatically. The extension name, installation path and storage schema stay stable for existing dictionaries and settings. The stock input and GSM adapter sources stay out of the packaged app.

## Update the upstream release

1. Choose a version from [Yomitan releases](https://github.com/yomidevs/yomitan/releases).
2. Run `node scripts/sync-yomitan.mjs VERSION --check` to download the official Chrome ZIP, verify its published digest and test assembly. An existing download can be supplied with `--archive path/to/yomitan-chrome.zip`. The check runs offline for the currently pinned version when given its ZIP.
3. Run the same command without `--check` to replace the vendor snapshot, update the pin and rebuild. If a module or markup anchor moved, update the GSM adapter or builder and rerun the check.
4. Run the checks below. Review changes to the upstream scanner, popup positioning and extension messaging when updating. The GSM adapters use upstream internal methods that may change between releases.
5. Commit the new snapshot, pin and any GSM adapter changes together.

## Verify

- `node scripts/yomitan-integration.mjs --check` compares every generated file with a fresh assembly.
- `npm run test:ts` and `npm run test:desktop` run the application suites.
- `npm --prefix GSM_Overlay run test:yomitan-electron` imports a dictionary in a disposable profile, updates a stale worker, and drives real scan, popup, controller and mining paths. Anki writes go to a fixture.
- `node scripts/test-native-desktop.mjs yomitan` runs the native import and reopen scenarios with a built desktop executable. `node scripts/test-native-transfer.mjs` checks profile migration and persistence.
