# Fullscreen 4:3 capture on Windows

On December 3, 2026, three independent GSM source snapshots of 機神咆吼デモンベイン ver1.00 all measured 2560 × 1440. Columns 0–319 and 2240–2559 were black. Game content occupied the full height. The preview detector returned the rectangle starting at (320, 0) with dimensions 1920 × 1440.

| Measurement | Full capture, trim at mining | Crop before recording |
| --- | ---: | ---: |
| Packed RGBA per frame | 14.06 MiB | 10.55 MiB |
| Recorder and encoder CPU, core equivalents | 0.653 | 0.515 |
| Screenshot extraction and JPEG encoding | 498 ms | 306 ms |
| Final JPEG dimensions | 1920 × 1440 | 1920 × 1440 |

## Recording

A separate GSM replay worker captured the live game window using Windows Graphics Capture, native resolution, H.264 at 15 fps, CRF 23, and audio capture disabled. Each run had a 1.2-second warmup followed by 10 seconds of measurement. Four runs in each mode used the order full, cropped, cropped, full, cropped, full, full, cropped. The table reports medians. CPU is the sum of user and kernel CPU seconds for the worker and its encoder children per second elapsed. Both modes sustained the requested frame rate.

The Windows compositor still supplies a window surface. For a saved crop, the WGC callback copies just the selected rectangle into a smaller staging texture. CPU readback, color conversion, the raw encoder input and replay video all use the cropped dimensions. At 15 fps this removes about 53 MiB/s from the raw encoder input. Independent full-source reads remain available for OCR and crop editing.

The roughly 21% CPU saving was measured on this machine and game scene. Motion, recording resolution, frame rate, and concurrent OCR can change the result. The measurements exclude the game, desktop compositor and GPU utilization.

## Mining

The matched inputs were generated from the same four-second Demonbane replay using the recorder's x264 preset and CRF. One preserved the full frame, the other applied the measured crop and carried GSM's capture-crop metadata. A separate live test verified the native worker writes that metadata and the expected dimensions to both a private mining replay and a longplay.

Six trials per mode used a fresh replay file for each job. Each trial sought to one second, extracted a PNG through `MediaTools::get_raw_screenshot`, then exported a JPEG at FFmpeg quality 3 through `MediaTools::encode_screenshot` with mining-time black-bar trimming enabled. The full replay produced `crop=1920:1440:320:0`. The capture-cropped replay skipped the detection pass. The measured interval covers screenshot processing. Audio, OCR, Anki and user review were outside the timing.

## Preview behavior

While GSM is visible, the top banner checks the recording source every 10 seconds. It reuses the recorder’s frame when it contains the whole window. With a saved crop, it takes a single uncropped snapshot to see whether the game now draws outside that rectangle. The Windows recorder continues capturing only the selected region between checks. The wizard and preview use the same interval and can also check the selected window while recording is stopped.

Two matching samples produce a one-click crop offer. If a 4:3 scene expands to fill a 16:9 window, visible content at both previously trimmed sides produces a **Restore full 16:9 frame** offer. The worker rechecks the rectangle on click before saving or removing the crop. The secondary action remembers the dismissed suggestion for the game and its current crop.

Five checks during a separate live Demonbane recording returned the same 1920 × 1440 rectangle. The optimized worker took a median of 1.57 ms per request including local communication. The stopped wizard check found the same rectangle. The worker accepted that rectangle and rejected one changed by two pixels.

With a deliberately narrower crop on a separate Demonbane recording, two full-window probes 10 seconds apart recovered the same 1920 × 1440 picture in 69 ms and 67 ms of elapsed time. A controlled Windows capture also switched from 480 × 360 to a full 640 × 360 and back. Two samples agreed on the wider frame, and a fade to black before the click invalidated the pending restore.

**Crop black bars** remains available in the preview to inspect an outline or adjust the edges manually. **Use full frame** and **Apply crop** remove a saved crop. Applying a change starts a fresh active replay buffer and continues an active longplay in a new file.

The preview outlines the image and shows the panel background outside it. Real black bars remain visible inside the outline. The editor shades only captured pixels outside the proposed crop.
