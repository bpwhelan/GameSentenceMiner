# Desktop CPU and memory measurements

Measured on Windows on December 26, 2026, with a Ryzen 7 5800X and an RTX 5070. Both sides use the same local development build profile, which optimizes the capture, overlay and replay crates. The baseline is the working tree before this pass, including the edits already present on top of commit `1adf65f8`.

## Live Windows recording

The fixture drew a numbered, silent 1920 × 1080 window at 60 Hz. The recorder used Windows Graphics Capture and direct D3D11 AV1 NVENC at 30 fps, CRF 23, with a 30-second replay buffer. Each trial warmed up for two seconds, recorded for another 18 seconds, then saved a four-second clip. Three trials per build alternated which build ran first. The CPU and RAM figures cover the worker during recording, excluding the fixture, startup and export.

| Metric | Before | After |
| --- | ---: | ---: |
| Private resident memory at the end of recording | 46.8 MiB | 39.2 MiB |
| Median working set during recording | 96.6 MiB | 88.7 MiB |
| Process cycles per second | 95.3 million | 95.4 million |
| Four-second save, including FFmpeg | 493 ms | 536 ms |

Private resident memory fell by 7.6 MiB while process cycles per second were essentially unchanged. The three unaligned saves per build varied from 493 to 545 ms before and from 473 to 571 ms after. All six clips decoded to 120 frames at 30 fps. The frame counters advanced in order. Audio was tested separately with synthetic timed samples and real FFmpeg processes.

### Replay export with matched cuts

Export time depends on how much of the first group of pictures FFmpeg has to re-encode. A second test triggered saves on the same video ticks across four recording sessions, in baseline, updated, updated, baseline order. Each session saved 12 four-second clips at one-second intervals, starting at tick 158. Both save modes sampled both positions within the two-second keyframe interval. All 48 saves ended on the requested tick and decoded to 120 frames each.

| Median wall time for 12 saves per build and mode | Before | After |
| --- | ---: | ---: |
| Standard replay | 492.46 ms | 462.69 ms |
| Private mining clip | 110.51 ms | 91.93 ms |

### Repeated Windows capture

With the separate static 1080p fixture, fetching a cached RGBA frame fell from a 1.28 ms median before the final color-sharing change to 0.01 ms afterward. The two measurements are from successive builds within this pass. The final fixture ran twice and both runs had a 0.01 ms median. This measures a cache hit on the direct capture path. Acquiring a new frame and recognizing text are separate operations.

## Fixed workload

The native benchmark uses a fixed mix of frame hashing, OCR preparation, Japanese text comparison, packetization, replay buffering and snapshot creation. The total is sensitive to the mix and repetition counts, especially the file-read benchmark. It excludes OCR model inference, live capture, the WebView, other desktop services and external processes. Use these figures to compare the code paths under test. A game's CPU and RAM use will depend on its resolution, frame rate and settings.

| Metric | Before | After |
| --- | ---: | ---: |
| Process CPU time, user plus kernel | 6.29 s | 2.99 s |
| Peak working set | 48.9 MiB | 38.8 MiB |
| Peak process commit | 45.0 MiB | 35.5 MiB |

Four runs per build alternated the order in each pair. Each operation had a warmup and seven timed batches. The table reports the median of the four per-run medians. Allocation counts include the new size of each reallocation. They measure bytes requested per operation, which can exceed the amount held at one time.

| Operation | Before | After | Allocated before | Allocated after |
| --- | ---: | ---: | ---: | ---: |
| Fingerprint a fresh color frame | 1,157.62 µs | 697.63 µs | 64 B | 0 B |
| Fingerprint a fresh gray frame | 291.66 µs | 187.47 µs | 64 B | 0 B |
| Fingerprint a masked dialogue crop | 223.68 µs | 150.14 µs | 224 B | 0 B |
| Prepare and scale a color frame | 13.01 ms | 8.59 ms | 29,740,920 B | 13,152,056 B |
| Prepare and scale a gray frame | 4.84 ms | 3.79 ms | 7,579,320 B | 3,432,056 B |
| Match Japanese text blocks | 48.96 µs | 25.78 µs | 33,044 B | 11,464 B |
| Compare OCR strings | 25.65 µs | 1.67 µs | 4,960 B | 0 B |
| Packetize a 120 KB H.264 keyframe | 31.81 µs | 9.05 µs | 243,348 B | 123,140 B |
| Snapshot with a group of pictures still open | 1,092.05 µs | 1.28 µs | 3,091,380 B | 5,224 B |
| Read MPEG-TS from memory | 2.32 ms | 1.87 ms | 12,508,005 B | 4,792,529 B |
| Read MPEG-TS from a file | 49.31 ms | 1.70 ms | 12,508,119 B | 4,792,643 B |

- The deterministic 1080p inputs were RGBA8 or Gray8. The dialogue crop measured 1800 × 224 with a 137 × 64 exclusion. Each changed-frame operation included one input copy, fingerprinting, original-color preparation and scaling to 75% on each axis. Fresh frames still check every unmasked pixel. Reusing the identical Windows capture object within one OCR configuration skips hashing altogether.
- After a 75% resize, releasing the idle worker's scratch space returned 6,220,804 bytes at 1080p and 24,883,204 bytes at 4K for RGBA. Both sizes returned to zero retained scratch bytes in the allocator check.
- The replay input comprised 120 pictures in two groups, 4,568,212 bytes of MPEG-TS. Both implementations returned the same 4,501,472-byte snapshot. Retained heap for the ring fell from 6,288,205 to 4,573,729 bytes. A counting reader needed 71 calls, down from 24,300. Real pipes can return short reads.
- For five minutes of 512-byte AAC packets, snapshot allocation fell from 7,200,768 to 1,760 bytes. Saving ten seconds allocated 64 bytes, down from 241,152. These figures cover selecting and sharing packets. The encoded data still has to be written at export.

## Reader and correctness checks

A Node.js benchmark applied a single live edit to an ordered history. Nine timed batches after warmup measured 9.9 to 3.1 µs for 40 rows and 189.9 to 28.0 µs for 1,000 rows. These timings cover state updates only. A deterministic comparison of 15,000 mixed append, update, expiration, freeze and snapshot events produced the same reader state after every event. Another 10,000 snapshot transitions matched as well. Refreshing the last 40 lines of a 1,000-line history took 141.11 µs, down from 462.49 µs.

Comparisons with the previous implementation matched on 24,000 OCR preparation cases, including masks and packed coordinates, and 30,000 Unicode matching cases. A separate comparison of 1,500 MPEG-TS streams covered 9,709 encoded pictures, fragmented input, damaged headers and timestamp rollover. Output packets, replay group boundaries and timing matched.

The desktop suite passed 483 tests with 17 opt-in tests skipped. The Windows fixture ran three of the opt-in tests separately. Additional passing checks included 1,248 TypeScript tests, 38 replay tests including real FFmpeg exercises, six capture tests, 49 input server tests, 94 overlay unit tests and 21 overlay integration tests. Four optional overlay tests were skipped. The renderer type check and localization checks passed for all six locales.

## Running the integration checks on Windows

The Windows capture script opens its own temporary test window and uses a separate profile. The replay integration tests require a local FFmpeg installation.

```powershell
npm run build:tauri
npm run test:desktop
npm run test:ts
npm run i18n:check
cargo test --locked -p gsm-capture -p gsm-overlay -p gsm_overlay_server --lib -- --test-threads=1
cargo test --locked -p gsm-overlay --test overlay_tracking --test wrapped_dialogue -- --test-threads=1
$env:GSM_CAPTURE_TEST_FFMPEG = "$env:APPDATA\GameSentenceMiner\ffmpeg\ffmpeg.exe"
cargo test --locked -p gsm-replay --lib -- --include-ignored --test-threads=1
node scripts/benchmark-native-ocr-pipe.mjs
```
