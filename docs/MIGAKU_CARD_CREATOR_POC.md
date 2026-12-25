# Migaku Card Creator integration — proof of concept and native port notes

This is a proposal for an optional mining workflow, based on a working personal prototype for GSM v2026.11.0 (Python backend package `2026.11.0.post2`), Brave on Windows, and Migaku Early Access 1.33.0.7. The historical [source patch](migaku-card-creator-legacy.patch) is included for review. It applies to the tested Python release. Main has since migrated to Tauri/Rust, so the notes below describe a possible native port.

## Motivation and workflow

1. Read game dialogue in a browser text feed with the Migaku extension enabled.
2. Hover a word, choose a definition, and click Migaku's usual orange **Send to Card Creator** button.
3. GSM generates the game's screenshot and, if speech is detected, the trimmed recording for that dialogue.
4. The screenshot and audio appear in the editable Migaku draft. The user can adjust the definition, image, sentence, or trim the audio with Migaku's built-in editor before creating the card in Anki or Migaku Memory.

The prototype has an automatic mode and a manual Prepare media action for a selected sentence. Both reuse GSM's capture pipeline. No changes were made to the Migaku extension or Anki, and no private Migaku API was required.

## How the prototype connects the two applications

### Browser text feed

The standalone Reader subscribes to `/ws/texthooker`, requests a `text_v2_snapshot`, and associates every dialogue element with its corresponding GSM line ID. Subsequent append, update, freeze and expire events maintain the mapping.

Migaku injects an open shadow root hosted at `#MigakuShadowDom`. The Reader installs a capturing click listener on `window`. The event's composed path exposes elements inside the shadow root, so a click on the orange Send button can be distinguished from Migaku's separate Create action:

```js
const path = event.composedPath();
const inMigaku = path.some(node => node.id === 'MigakuShadowDom');
const isSend = path.some(node =>
    /^ID:UiDictEntry\.send\.\d+$/.test(node.getAttribute?.('aria-label'))
);
```

In the tested extension, the looked-up word has Migaku's `-mgk-hover` CSS class. The Reader finds the unique rendered GSM row containing that marker before the popup closes. If there is no unique match, it leaves media capture to the manual selector. It does not prevent or change the Migaku click itself.

The Reader POSTs the exact row ID to a local `/migaku-media` endpoint. A job ID is used to poll progress and optionally cancel. The prototype restricts the POST to local, same-origin JSON requests and allows one pending media delivery so a second request cannot silently replace the first.

### Capture and delivery

On the Python release, the request tagged an existing GSM media-only replay job with a Migaku job ID. When the saved replay became available, the helper reused GSM's screenshot/audio and VAD functions, wrote media into a unique output folder, and retained the concrete paths generated for that job.

Migaku accepts pasted image and audio files into its open Card Creator. On Windows, the prototype checks the foreground window title (`Migaku | Card Creator`) and process (Brave in the tested setup), waits briefly for the draft, puts the generated file paths onto the Windows clipboard as a single `CF_HDROP` file list, and simulates Ctrl+V. Migaku imports the files into its media fields. The user reviews the draft and submits it themselves.

## Native port considerations

These are suggestions for discussion. The native application is not changed by this proposal. The main contribution is the optional Migaku delivery workflow. The standalone Reader is included in the historical patch to reproduce the experiment; its visual layout and other preferences can be discussed separately before any upstream UI changes.

### Reuse existing Rust components

Main already implements the media-only path:

- [`texthooker/src/components/App.svelte`](../texthooker/src/components/App.svelte) submits `/create-media`; its UI or a lightweight browser-reader mode could expose the manual and automatic options.
- [`src-tauri/src/text_intake/feed.rs`](../src-tauri/src/text_intake/feed.rs) dispatches the route to [`mining/media_folder.rs`](../src-tauri/src/mining/media_folder.rs), whose `queue` and `create` resolve line IDs, queue jobs, and capture media. Consider a separate delivery option/result for Migaku that returns the exact files for the job. The existing generic export currently opens the screenshot selector and output folder, which are useful for manual exports but would interrupt automatic delivery.
- [`native/gsm-mining/src/reader_folder.rs`](../native/gsm-mining/src/reader_folder.rs) already stages and publishes unique media directories. It could provide the exported screenshot and audio paths explicitly so concurrent exports cannot be mixed.
- [`native/gsm-mining/src/reader_media.rs`](../native/gsm-mining/src/reader_media.rs) supplies line capture and VAD logic. A strict voice-only result is needed for automated draft delivery: the current `LineReplay::audio` playback path retains the original WAV when VAD yields no output. It is suitable for playback but would send noise/silence into Migaku if reused directly without checking actual speech detection.

Consider implementing the Windows file-list paste in a small native delivery component. An official Migaku integration hook would be preferable if one becomes available. Otherwise, separate browser-specific detection from capture and delivery; allow additional supported Chromium browsers, guard foreground/focus and draft changes, and retain manual export as a fallback. Avoid shipping a Python dependency or requiring a desktop macro app.

### Suggested Rust interface (illustrative)

The current native export route can keep its existing behavior. A distinct delivery request could reuse the same selection, capture and export services and return a structured result rather than infer the pertinent paths by scanning output directories. For example:

```rust
// Illustrative types, not compiled implementation.
struct MigakuMediaRequest {
    line_id: String,
}

struct CapturedMedia {
    screenshot: Option<PathBuf>,
    voiced_sentence_audio: Option<PathBuf>,
}

enum DeliveryStatus {
    Queued,
    Capturing,
    WaitingForCreator,
    Delivered,
    Cancelled,
    Failed(String),
}
```

In the gateway, validate opt-in, origin and the explicit line ID before creating a request-scoped job. The existing `select_many`, `Input::for_group`, screenshot encoding and VAD services can supply its media. A delivery adapter should consume only the resulting concrete paths, with no attempt to deliver a cancelled or stale job. The same interface could support a future official Migaku importer or other platform-specific implementations.

### Settings and expected behavior

- **Opt-in Card Creator media delivery mode.** Keep traditional Send to Anki / Anki enhancement and Migaku draft delivery as separate choices. On the old release we disabled GSM's Anki enhancement (`anki.enabled`) to avoid a second post-creation modification. Migaku itself still submits the card when the user chooses Create. Upstream could disable enhancement only for Migaku-handled jobs or present a clear option, keeping other workflows available. Do not silently change existing application or profile preferences.
- Respect the user's existing screenshot, audio, VAD, and output settings. In Migaku delivery mode, if voice detection fails or there is no speech, attach the screenshot only. Preserve the draft's existing Migaku pronunciation or generated audio. Short voiced clips of three seconds or less were placed in Word Audio by the tested extension; the prototype adds a silent tail to 3.15 seconds to route them into Sentence Audio. A proper field-targeted import would remove the need for padding.
- Provide cancellation and outcome information. Ensure only the matching draft receives the matching job; when the draft cannot be identified safely, make the prepared files available for manual attachment. Do not activate arbitrary windows or send a keystroke into an unrelated application. Clipboard replacement should be disclosed or configurable; restoration of some Windows clipboard formats can fail and must not prevent an otherwise valid media transfer. The personal prototype replaces the clipboard.
- The browser text feed and Windows file-list paste are separate from GSM's own built-in WebView dictionary support. Preserve platform and browser differences, including Brave-specific behavior of the prototype. Local endpoints capable of desktop actions need explicit localhost/origin checks, user opt-in and review of gateway/proxy handling.

### Replay and media timing learned during testing

The initial prototype sometimes captured a screenshot 3–5 seconds early. The underlying problem was mixing the text timestamp with the replay file's write-completion time. OBS took roughly three seconds after the save request to finish writing on the tested machine. Using the file write time as the replay end incorrectly shifted the capture backward.

Use the actual replay recording-end timestamp when available, or record the save-request time close to the capture as a fallback. In the native code, `LineReplay.recording_end` and `MediaTools::get_screenshot_time` in [`native/gsm-mining/src/ffmpeg.rs`](../native/gsm-mining/src/ffmpeg.rs) already accept an explicit timestamp. Ensure the live replay path supplies a reliable timestamp for both screenshot and audio, while imported/saved clips retain their original manifest timestamps.

```text
position_in_replay = replay_duration - (recording_end - dialogue_timestamp)
screenshot_position = position_in_replay + configured_screenshot_offset
```

The game can emit a dialogue while a scene is still fading or text is still being rendered. A two-second **Beginning** screenshot offset worked better than one second in the tested visual novel, once the replay clock was fixed. Keep this adjustable; the proper delay varies by source/game. Bound capture to the selected dialogue's actual successor and the playable replay interval where practical, and support the existing middle/end strategies.

For audio, use the actual next dialogue as the end boundary (when it exists within the replay). The old `GameLine.get_next_time()` required an Anki mining timestamp, which can be unset for a pre-card draft. Main's `media_folder::create` currently filters the audio cutoff on `mined_time_epoch`, so consider the explicit successor for this particular pre-Anki export mode. Use the same replay clock for audio and image, honor VAD start/end and existing trim/padding settings, preserve a small natural lead-in, and avoid attaching preceding voices or fallback background noise. When the line begins outside the saved replay, report the failure instead of capturing a different line.

### Optional text feed preferences (separate UI discussion)

The separate Reader was also tuned for Migaku's browser extension. Its layout and preferences may be useful independently:

- Full-width Japanese text, configurable text size, minimal stable-height header (66 CSS pixels to align with the observed Migaku toolbar), and isolated control styling to prevent Migaku's text parser from altering live counters.
- A visible per-line selector. When replay media expires, the old text stays readable in chronological order and only its media action is disabled. Offer follow-new-lines and clear-history controls; the prototype scrolls to the newest appended dialogue.
- Reading time, character count and characters per hour; one minute without new/changed game dialogue pauses time and speed, even when browsing older lines. Fixed blurred placeholders reveal figures on hover/focus. These are preferences, so they can coexist with the current Reader's other follow, retention and stats policies.
- Keep a stable ID for each line through corrections and reconnects. Avoid replacing an unchanged paragraph while a popup is open.

## Validation and scope

The supplied historical patch was generated and applied cleanly against the unmodified installed Python release. It includes the Reader source and all three backend change points. It uses system Japanese font fallbacks in place of the local font binary, and a generic demonstration sentence.

We tested actual in-game media transfer on Windows on the old release, pasted image/audio together into an unsaved Migaku draft, and checked selection, expiry, voice-gating, request cancellation, UI state and screenshot/replay timing in controlled tests and saved recordings. The most recent screenshot-clock fix was verified against a saved replay; the native port remains unimplemented and its tests remain to be run.

A native implementation should add tests for the explicit line ID and timestamp, missed/out-of-buffer lines, screenshot-only results, short voiced clips, concurrent/cancelled exports, stale draft/focus and unrelated clipboard changes, and optional Anki-enhancement behavior. The maintainer can choose which frontend preferences to include separately.
