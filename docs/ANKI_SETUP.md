# Set up Anki in GSM

Open **Find** and search for **Anki setup**, **Lapis**, **Kiku** or **Senren**. The shortcut is **Ctrl+K** on Windows and Linux or **⌘K** on macOS. Choosing a preset here opens the form with that card type selected. You can also use **Card mining → Basics → Set up Anki**.

## Choose how much to change

- **Keep my existing setup.** If the note type is already installed, open **Card mining** and choose **Note type** in **Basics** or **Anki → General**. For a compatible layout, GSM offers to update the field names. Review each change, then choose **Update fields** or **Keep current fields**. This works for renamed models when the layout is unambiguous. Capture preferences, overwrite rules, grouping and dictionary settings stay as they were.
- **Set up a recommended card type.** Use the setup form to install or reuse a named note type, configure mappings and optionally configure the reader inside GSM. This affects the **active** GSM profile. Check the name in the form, especially if you were editing a different profile. To switch, choose the profile in **Card mining → Profile**, then click **Use profile** next to its name. Selecting a profile for editing alone leaves the active profile unchanged.

## Install or reuse a recommended card type

1. Open Anki with [AnkiConnect](https://ankiweb.net/shared/info/2055492159) enabled. If you changed its address, check the AnkiConnect URL in GSM’s Anki settings.
2. Choose **Lapis**, **Kiku** or **Senren**. Use **Load decks** to pick a deck from Anki, or type a deck name. GSM creates the deck if necessary.
3. Expand **Review changes and field mappings** to check which fields will be overwritten. If you use GSM’s Yomitan or OwOtan, choose whether to configure that reader too. Hachidori setup is manual.
4. Choose **Install and set up**. GSM reuses a note type with the expected name. If it is missing, GSM downloads the official package and opens the import screen in Anki. Complete the import there and choose **Finish setup** in GSM. Packages can include example cards and decks.
5. If the active GSM profile or the selected reader changes during setup, review the new choice before continuing. GSM makes a backup under `backup/config/` in its data folder before applying the mappings. This backup covers GSM settings only. It does not undo a package import in Anki.

Automatic import uses Anki’s import window and requires Anki on the same computer. If Anki is on another computer, import the package there and retry. To upgrade an existing note type, follow its author’s update guide.

## Check the first card

In **Reader**, advance the game until a line appears. Follow the lookup hint above the text, choose **+** in a dictionary entry and check the new card in the selected deck. Confirm the word and sentence. If you enabled audio or screenshots, also check the recording and image.

- **No dialogue appears.** Choose **Check text capture** in the empty reader. If intake is paused, choose **Resume**. Verify a line in [Reader](DESKTOP_READER.md) before changing Anki fields.
- **GSM saved its settings but the reader step failed.** Open the selected reader’s settings, then choose **Apply settings again** in the setup window. The reader has its own profile, separate from the GSM profile.
- **Using browser Yomitan or a manually configured reader.** Set the deck and note type in that reader. For browser Yomitan, choose **Copy Yomitan field table**, open **Anki → Configure Anki flashcards**, and copy each value into the matching field. The table is for reference.

## Applied GSM settings

| Setting | Lapis / Kiku | Senren |
| --- | --- | --- |
| Word | Expression | word |
| Sentence | Sentence | sentence |
| Sentence audio | SentenceAudio | sentenceAudio |
| Screenshot | Picture | picture |
| Sentence furigana | SentenceFurigana | sentenceFurigana |
| Game / source name | MiscInfo | miscInfo |

Anki updates are enabled, and the mapped context fields use overwrite mode. Audio and screenshot capture toggles, tags and confirmation preferences are preserved. Optional video/previous-context mappings absent from the new model are cleared. AI output maps to `SentenceTranslation` / `sentenceTranslation` when present, without enabling AI. If the existing AI field is unsupported and there is no translation field, adding AI output to Anki is disabled. GSM's field grouping is retained only for Kiku, whose `data-group-id` format it supports.

For existing Senren v4 models, AI output uses `sentenceEng`, and Yomitan maps `pitchPosition`, `pitch`, `frequency` and the older pitch-based `reading` field. After setup, the field table and its copy action use the fields actually installed in Anki. See the [Senren v5 field renames](https://github.com/BrenoAqua/Senren/releases/tag/v5.0.0).

## Reader profiles

Automatic configuration creates a separate profile in GSM’s Yomitan or OwOtan, such as **GSM - Lapis**. It copies the active reader profile’s dictionaries and lookup preferences. GSM reuses an identical generated profile when possible and preserves previous profiles when it needs a new one.

Setup enables the Anki connection, assigns the deck and model, keeps existing tags and adds tags required by GSM’s card filter. It sets the term card formats, including Expression and Reading, and preserves the kanji formats. It reads the saved settings back before confirming success.

The reader supplies word audio and dictionary results. GSM supplies sentence audio and screenshots. The glossary uses the enabled definition dictionaries. Pick a primary dictionary afterward if you want a separate main definition. Pitch and frequency fields need suitable dictionaries.

## Official sources

- [Lapis setup and releases](https://github.com/donkuri/lapis#how-to-use-lapis)
- [Kiku installation](https://kiku.youyoumu.my.id/installation.html) — Anki 25.09 or later. The optional Kiku Note Manager enables its Kanji Web cache.
- [Senren Yomitan setup](https://brenoaqua.github.io/Senren/yomitan/) and [releases](https://github.com/BrenoAqua/Senren/releases)

Downloads use an allowlisted repository, a 64 MB limit, size checks, GitHub's SHA-256 digest when supplied, and package-structure validation. Cached packages live under the GSM data directory's `downloads/anki-note-types/` so Anki's asynchronous import can finish reading them.

## Validation

The renderer tests exercise the dialog and the shortcut from Mining settings. The desktop tests include the native preset mappings and reader selection. None requires a personal Anki collection.

```powershell
npm run test:ts -- components/NativeDialogs.test.tsx components/tabs/MiningSettings.test.tsx components/tabs/SettingsTab.test.tsx
npm run test:desktop
```
