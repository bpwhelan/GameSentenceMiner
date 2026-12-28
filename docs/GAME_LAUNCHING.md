# Launch a game from Reader on Windows

Select a saved game in **Reader** and click **Launch game**. When GSM detects
the running game, it uses your existing capture, OCR, text hook and overlay
settings. While the game is running, **Launch options** stays available.

GSM can remember the full executable path when it matches an OBS capture to
a running window. If the game has several installations or GSM cannot find
the executable, use the arrow beside **Launch game** to open **Launch options**.
Choose **Browse** or try **Detect from running game**. For Yuzu, select the
emulator and the game ROM.

- **Save** stores these options for this game. Renaming the game keeps them.
- **Save and launch** starts the game once the save succeeds.
- **Cancel** discards your edits. Escape or clicking outside closes the form
  and keeps the edits for this session. If you click **Launch game** with
  unfinished edits, GSM opens the form for review.

## External launchers

Expand **Arguments, folder and custom launcher** to set game arguments, a
working folder or a launcher. The working folder defaults to the folder
containing the game executable. Leave **Custom launcher** empty to let GSM
launch recognized Steam games through Steam and other games directly.

Choose a launcher executable to use a custom command. In its argument template,
`{game}` inserts the game path and a separate `{args}` argument expands to the
game's arguments. Use Windows double quotes around paths and values that contain
spaces. GSM passes arguments directly to the executable. Shell commands and
environment variables are not expanded.

| Launcher | Launcher arguments |
| --- | --- |
| Special K / SKIF | `"{game}" {args}` (the default) |
| Locale Emulator / LEProc, default or existing game profile | `"{game}" {args}` |
| LEProc, explicitly use/configure a game profile | `-run "{game}" {args}` |
| LEProc, a specific global profile | `-runas "PROFILE-GUID" "{game}" {args}` |

The launcher must already be installed. GSM does not bundle locale emulation or
manage locale profiles. A successful request means Windows started the game or
launcher. A launcher may still display its own error or configuration window.
Games run independently and are not stopped when GSM closes.

See the [SKIF command-line options](https://github.com/SpecialKO/SKIF#command-line-arguments) and the
[LEProc command-line implementation](https://github.com/xupefei/Locale-Emulator/blob/master/LEProc/Program.cs).
[LunaTranslator's quick-launch flow](https://docs.lunatranslator.org/en/basicuse.html#quick-launch-and-hook)
provided light inspiration. GSM continues to use its existing automatic detection
after the game starts.
