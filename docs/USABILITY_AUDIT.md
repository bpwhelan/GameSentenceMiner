# Making GSM easier to use

**December 2026 desktop review** · Baseline `1adf65f8` · Tauri desktop, React renderer and the paths between GSM, the reader, the overlay and Anki

## Start with the first line of dialogue

A player should be able to select a game, see a line of dialogue on Home and look up a word before learning about profiles, OBS scenes, hook codes or ports. Making a card is the next useful milestone for someone who uses Anki. A reader who never opens Anki should also have a clear way to finish setup.

The biggest recurring problem was having to know which component owns a task. For example, a player with an empty reader had to know where to set up capture, which game was active, and whether OCR or a hook made sense. The changes put a next action near each of those decisions. They also keep direct access to the underlying tools.

### Try the changes

| Goal | Where to start | What to check |
| --- | --- | --- |
| Get a first line | **Home → Add a game → Set up text capture** | Choose the running game. Use OCR for visible text or a text hook on supported systems. Advance the game and verify that dialogue appears on Home. |
| Use a dictionary | **Settings → Desktop → General → Open setup guide** | Choose languages and a reader. Install a dictionary if needed, then follow the lookup hint on Home. |
| Find an option | **Find**, **Ctrl+K** or **⌘K** | Try `Pomodoro`, `sentence audio` or `Kiku`. Use the arrow keys and Enter. Opening a setup form does not install anything. |
| Restore a frequent tool | **Tools → Customize tabs** | Pin the tools you need. The same controls are in **Settings → Desktop → General → Tabs & windows**, including **Use default tabs**. |
| Fix noisy text | **Tools → Text Processing** | Type a test sample to pause live updates. Enable the intended filter, check the output and resume following the game. |
| Make a first card | **Settings → Mining → Key Settings → Set up Anki** | Verify the active profile and deck, review field changes, then test one lookup and card. See the [Anki guide](ANKI_SETUP.md). |

If a tool is already pinned, open it directly on the tab bar. Platform availability still applies. An existing list of pinned tools can look different from a fresh installation.

## What changed and why

| Problem observed in the application | Change in this branch | Boundary kept |
| --- | --- | --- |
| Nine default Windows tabs gave occasional diagnostics the same prominence as reading. | Five default tabs cover Home, OCR, Texthook / Agent, Stats and Settings. Tools explains unpinned destinations. Find is always available. | Saved tab choices, platform checks and direct navigation remain. Stats can also be unpinned. |
| A new player could start at an empty library, or land on an empty capture page with no useful route back. | Home separates an empty library from a load failure and offers add, setup and retry actions. Capture tools can open the game picker or the add flow. The picker searches executable names and protects against submitting a hidden selection. | Existing libraries, browser text feeds and standalone OCR remain available. |
| Setup duplicated decisions and could make skipped steps look complete. | The guide uses the current reader, links to dictionary installation and continues on Home for game selection. Capture setup offers an OCR path from the preview. Back follows the route taken. | Setup can be paused. Unsupported hook steps are skipped. Saving an OCR configuration must succeed before continuing. |
| Running a feature now and starting it automatically looked like the same operation. | One startup choice controls when the overlay opens. OCR distinguishes drawing or editing areas from starting capture with a game. Game Automation names the target. | The existing storage format and per-game overrides remain. Manual OCR still works without a game. |
| Search required knowing the difference between desktop preferences, mining fields and overlay pages. | Find routes to controls, tools, filtered mining fields, Anki presets and specific overlay pages. It uses localized labels, descriptions and aliases. | The index excludes saved field values. The overlay still owns its settings. The standalone mining filter stays local to its editor. |
| An expert setting could look like a prerequisite. | Hook codes appear on demand, existing codes stay visible, and empty noise controls disappear. Key Settings leads with languages, input and Anki. Connections and audio timing expand on demand. | Custom hooks, Agent scripts, direct connections, manual mappings and tuning controls are still editable. |
| A selected profile, an active profile and a game were easy to confuse. | Mining names both profiles when they differ. Activation names its target. Anki setup identifies the active profile, explains overwrites and checks for changes during setup. | Editing another profile does not activate it. Shared connections keep their scope. Opening a preset is separate from applying it. |
| A mistyped rule or a failed save could be hard to spot or recover. | Window matching has a simple suggested rule and an explicit editor. Shared WebSocket addresses are checked before saving. Text filters explain disabled rules, distinguish filtered output from errors and support undo after removal. Preference and automation editors retain failed changes for retry. | Unknown automation settings and unrelated game records survive saves. A failed read must not overwrite a saved configuration with defaults. |
| Short windows, translated labels and low contrast obscured useful controls. | Setup actions stay reachable, longer labels wrap, dialogs contain keyboard focus and theme text colors are checked against their backgrounds. | Existing themes and accent colors remain selectable. All six desktop locales were updated. |

## What to remove, hide or keep

**Removed.** The obsolete embedded frame had no callers in the desktop shell. The retired built-in hook controls, duplicate setup actions, redundant status text and competing overlay startup checkboxes added choices with little useful information. The [native hook service](../src-tauri/src/texthook_coordinator.rs) already returned an empty list of built-in targets and reported that the advance command was unavailable. Existing profile data is left alone. The replacement for the startup checkboxes represents all three useful choices.

**Available on demand.** Text Processing, Speech Recognition on Windows, Game Automation and Logs were moved into Tools on a fresh Windows installation. Advanced window matching, hook codes, card field tables, ports and audio offsets remain reachable. These features each solve a real problem for some setups. Frequency of use cannot be inferred from code size.

**Keep until a replacement is proven.** The desktop and web Stats views, browser text feed, existing launcher records, standalone OCR, manual Anki mappings and the separate dictionary integrations have distinct behavior or stored data. The [earlier trim review](trim-candidates-2026-09-28.md) predates substantial native desktop work. Recheck any proposed deletion against the current callers, saved files and fallback behavior.

## What to investigate next

These are proposed experiments. The branch leaves these product decisions open.

| Priority | Remaining friction | Smallest useful experiment | How to decide |
| --- | --- | --- | --- |
| 1 | A running capture engine can still produce an empty reader. The player has to interpret several status indicators. | On explicit request, show the last successful stage for the selected game, from source to captured line to filter output to reader. Link only to the first failing stage. Avoid displaying captured text in diagnostics by default. | Give a tester a missing area, a disconnected source and a filter that removes every line. Check whether they can resolve each without opening Logs or reinstalling anything. |
| 2 | Adding a game still asks players to understand capture targets, executable names and sometimes OBS scenes. | Offer the foreground game as a previewable suggestion with a visible alternate picker. Keep capture cards and existing OBS scenes available. | Try a launcher that spawns another executable, two windows with the same name, emulators, and a capture card. Reject a default that silently attaches to the wrong window. |
| 3 | Profile inheritance and automatic switching remain hard to predict. | Show a read-only summary of the active game, its base profile, overrides and global values before linking or resetting a game. | Ask a player to change screenshots for one game only. Verify a second game retains its values and ask the player to explain why. |
| 4 | The overlay still has many destinations, and its controls and the desktop reader have different scopes. | Test a short task list for visibility, lookup, text source and controls. Keep all settings searchable and show which window each action affects. | Compare time to reveal text, change a lookup shortcut and return to the game. Check existing keyboard and controller workflows. |
| 5 | OCR setup can still require engine, model and timing decisions before a player knows why recognition failed. | Try a single-area sample scan that shows recognized text and lets players change engine or language only if necessary. | Test low contrast, vertical text, multiple dialogue boxes, missing models and offline operation. Preserve manual area settings and avoid unsolicited downloads. |
| 6 | Stats has desktop, embedded web and browser destinations. Logs also has separate levels of detail. | Inventory unique actions and saved entry points. Try one summary with links to specialized reports, and a compact troubleshooting view with a way to open full logs. | Remove a view only after confirming parity for goals, history, exports, deep links, offline use and saved preferences. |

## Evidence and limits

This is a code and interaction review. It uses the desktop components, native handlers, local tests and a temporary Chromium harness with simulated desktop responses. No product analytics or observed player sessions were available. Measuring how these changes affect player success or time to first card requires sessions with players.

- The [tab definitions](../electron-src/shared/desktopTabs.ts) and the native preference fallback give the fresh Windows defaults. An installation with preferences already saved follows those choices.
- The [overlay destination test](../electron-src/renderer/src/components/tabs/overlaySearchPages.test.ts) compares the searchable page list to the actual overlay markup. It covers 27 destinations across supported platforms. Individual platforms expose a subset.
- At baseline, muted text met a contrast ratio of 4.5 to 1 on both main surfaces in 4 of 40 generated palettes. After the change all 40 met that threshold. The lower of the two ratios in Solarized Light went from 1.92 to 6.10. The [palette tests](../tests/build/qt-theme-palettes.test.ts) guard the generated colors. Additional checks sampled rendered text across 24 screen states. They cannot account for every background image, focus state or assistive technology.
- Compact checks included the 800 × 500 desktop and 480 × 450 Anki window, keyboard navigation, cancellation, failed writes and six locales. The simulated sessions did not connect a real game, install a dictionary, import an Anki package or modify a player’s collection.

### Before wider rollout

Use fresh and existing profiles on Windows, Linux and macOS. Include players new to mining and experienced players with custom tabs, dictionaries and automation. Give each person the same goals in the baseline and proposed builds, alternating the order. Ask them to capture a line, look up a word, make a card in a disposable deck, recover from an empty feed, then switch games. Avoid giving them menu names.

Record first unassisted completion, where help was needed, wrong destinations, time to first line and first verified card, and unintended changes after the game switch. A faster first run is only useful if existing players can still find their tools and keep their settings and data intact.
