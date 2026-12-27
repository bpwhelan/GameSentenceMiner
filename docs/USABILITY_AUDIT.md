# GSM desktop usability review

December 2026 · Reader-first branch · Compared with the tab and Tools design at `44b018f2`

The first useful result is a line of dialogue the player can read. **Reader** opens with a choice of games or the current conversation. A player can add a window, test the text, repair capture and look up a word before deciding whether to use Anki.

For a walkthrough, start with [Read a game in GSM](DESKTOP_READER.md). The [Anki guide](ANKI_SETUP.md) and [Windows launch guide](GAME_LAUNCHING.md) cover the optional steps.

## What to try

| Task | Where to start | Expected result |
| --- | --- | --- |
| Read a new game | Open the game, then **Reader** | Select the running window, click **Add game**, draw around one line of dialogue and inspect the sample. Start automatic OCR and advance the game. The next line appears beside the capture controls. |
| Use an existing library | **Reader**, or the game name above the dialogue | Search and use the arrow keys and Enter. The conversation and game-specific controls follow the selected game. A duplicate name offers to open the existing game or edit the new name. |
| Work out why no text appears | **Resume** or **Check text capture** | Resume paused intake, check the window preview, scan once, or inspect the hook output. A failed preview provides a way to change the window. |
| Keep a working setup | **Text capture → When this game starts** | Change the startup mode, leave the reader and come back. Save the draft or discard it. Confirm that another game keeps its own startup choices. |
| Fix repeated or missing text | **Text filters** | Test an example before following live text again. Undo a rule change, then check the selected game's exclusions. If two sources are starting, review the warning in **Text capture**. |
| Read without controls | **Focus on reading** | Escape brings the sidebar back. Search dialogue with Ctrl+F or ⌘F. Clear the search to return to the conversation. |
| Look up a word | **Dictionary** | Install or enable a dictionary if needed and follow the lookup hint in Reader. The dictionary used for definitions is separate from the [Sudachi tokenizer](SUDACHI.md). |
| Find a setting | **Find**, Ctrl+K or ⌘K | Search for a game, `sentence audio`, `Kiku` or `Sudachi`. Open a result with Enter. Escape from Find keeps the current page. Opening an Anki preset leaves installation up to the player. |
| Configure one profile | **Card mining → Profile** | Select a different profile. Check the active and edited names before choosing **Use profile**. **Profiles and games** manages links and inheritance. |
| Review progress | **Stats** | Switch between **Summary** and **Dashboard**. Use **Make default** to keep a view. If data is slow, refresh or open Logs. |
| Investigate a failure | **Logs** | Show warnings and errors, search recent messages, then return to the full log. |

## What changed

### The sidebar is a map of the application

The old design required remembering which tabs were pinned, what lived in Tools and which settings belonged to another window. The sidebar keeps all supported desktop destinations visible. **Reader**, **Stats** and **Game automation** come first. Capture and study destinations are grouped below them. Logs and Settings stay at the bottom. Overlay opens its own window. The available engines and integrations still depend on the operating system.

The sidebar uses some horizontal space. In a small window, labels wrap and less important controls in the reader header become icons. Focus mode is the way to recover that width while reading. Local sections use horizontal navigation so pages such as OCR and Card mining do not need a second sidebar.

### Setup happens where the player needs it

The six-step introduction and separate capture wizard are gone. Language choices and optional dictionary installation share the game picker. They can be reopened from **Settings → General → Languages and dictionary**. Window thumbnails and capture devices are opt-in. Anki setup, scripts, custom launchers and network fields stay available without blocking the first line.

Text capture opens beside the dialogue. Its live controls act immediately. The startup section has separate save and discard actions. An explicit switch to OCR proposes automatic capture if OCR was off and retains on-demand capture when selected. A warning explains why two active sources can repeat a line.

### Errors have a specific next action

An empty library, failed window enumeration, a paused reader and a search without matches have different recovery actions. Adding a game can no longer silently replace an OBS scene with the same name. When a source name is already taken, GSM creates a separate input for the new capture. Removing a game names the target and explains what will be deleted.

Startup drafts stay with their game for the current session. GSM checks the target and saved setup before restoring a capture draft. It checks saved launch options before reusing a launch draft after a game switch. A launch with hidden unsaved edits brings them back for review. A failed save keeps the form open.

## What was kept

- The old pinned-tab preference is preserved for rollback. It has no effect on the new sidebar.
- The compact statistics summary and the full dashboard serve different tasks. The web dashboard still has **Tools** for database maintenance, imports, archives and synchronization.
- Profiles, manual field mappings, OBS, manual hook codes, Agent scripts, standalone OCR, the browser textfeed and the overlay remain available. Removing a duplicate route should never remove the underlying capability.
- Existing ports, supported platforms and dictionary installations carry over. Trying this branch can still change real settings when you save, install, remove or activate something. Switching branches does not roll back profile data.

## Evidence and limits

The review combined source inspection, renderer and native tests, isolated desktop checks and local Chromium interactions with simulated IPC. Layout checks covered all six desktop languages, light and dark themes, long game titles, 50-game libraries and windows down to 800 × 500. The checks also exercised keyboard navigation, cancellation, failed saves, draft recovery and conflicting game names.

The Windows WebView2 checks used temporary profiles. Reader, workspace and Card mining passed. One OCR retry returned the previous frame. After shortening the preview capture interval and releasing idle capture sooner, six consecutive runs showed the new frame and reopened the saved area. Yomitan, OwOtan and Hachidori each imported and reopened a local test dictionary. The dictionary checks also exercised lookup in Reader.

These checks establish behavior under the tested conditions. They do not measure how quickly a new player learns GSM, how well OCR performs on a particular game, or whether a real player's Anki mapping is correct.

## Next player trials

| Question | Trial | What to record |
| --- | --- | --- |
| Can a new player reach a first line unaided? | Start with a fresh profile and a game already showing dialogue. Give no menu names. Repeat with a black preview or wrong window. | Time to first usable line, failed attempts, requests for help and recovery path. |
| Are live and startup controls clear? | Ask someone to try a hook once, keep OCR for the next session and restart the game. | Which source runs on restart, unintended duplicate lines and whether the player predicted the result. |
| Can an experienced player transfer an existing setup? | Use two games with different capture settings and linked profiles. Change one game's audio settings and make a card in a disposable deck. | Time to verified card, wrong profile edits and changes to the second game. |
| Which advanced controls could move or disappear? | Watch users of standalone OCR, Agent, custom launchers, the web dashboard and the overlay complete their usual tasks. | Unique actions, hard-to-find controls, keyboard reachability and saved entry points. |

Run the same tasks on the previous and current designs in alternating order. Include keyboard and controller users and native Windows, Linux and macOS installs. Use disposable profiles for import, deletion and recovery trials.
