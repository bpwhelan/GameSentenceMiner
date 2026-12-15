# OwOtan in GSM

Choose **OwOtan** under **Settings → Dictionary** or during onboarding. The Home reader and overlay use the same OwOtan collection. Each reader has its own profile, so switching readers preserves its dictionaries and settings.

## Move a Yomitan collection

1. In Yomitan settings, open **Backup** and export your dictionary collection. Export your settings as well if you want to transfer profiles, dictionary order and Anki field mappings.
2. Select OwOtan in GSM and open its dictionary settings. Under **Backup**, choose **Import Yomitan dictionary collection** and select the collection JSON. Keep the settings window open until it reports the number imported. You can also install individual Yomitan-format dictionary ZIPs using the normal dictionary importer.
3. Use **Import settings** to load the separate settings export after installing the dictionaries. Check your active profile and dictionary order.

If a collection import stops, the status identifies the error. A retry skips titles already installed. Importing a collection needs temporary disk space for the export and the dictionary currently being converted.

## Build and verify

Run `npm run build:owotan` to assemble `GSM_Overlay/owotan/` or `npm run build:readers` to build all readers. The build checks the pinned input fingerprint. GSM shares the Yomitan lookup, mining and overlay adapters and keeps OwOtan-specific storage and migration code in `GSM_Overlay/integrations/owotan/`.

The source tag, commit, release archive SHA-256 and input fingerprint are in `vendor/owotan-release.json`. The vendored extension uses the tag's `ext/` sources, its base manifest from `dev/data/manifest-variants.json` with a Chromium-compatible version, and the generated web libraries and WebAssembly from the released Safari extension's `Resources/lib/`. Source maps and Safari page overrides are omitted. The host uses the same portable WebAssembly engine on every platform. [OwOtan source and releases](https://github.com/AuroraWright/owotan)

After building GSM, run `node scripts/test-native-desktop.mjs owotan` for dictionary import, Home and overlay lookups, mining, reader switching and persistence. Run `npm --prefix GSM_Overlay run test:owotan-electron` to migrate an actual Yomitan collection and verify its glossary, media, duplicate handling and GSM character dictionary update.
