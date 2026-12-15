# Windows replay with continuous animation

Three 14-second trials per recorder on a Ryzen 7 5800X and GeForce RTX 5070, NVIDIA driver 621.40, Windows build 26320. GSM used the local debug worker and OBS Studio 33.0.1 used its distributed build. Each trial recorded the same 1280 × 720 window presenting a numbered animation at 60 Hz with a 440 Hz tone. Both recorded the target application's audio and scaled the video to 2560 × 1440 at 30 fps.

| Median measurement | GSM through FFmpeg's RGBA pipe | GSM direct D3D11 → NVENC | OBS replay buffer |
| --- | ---: | ---: | ---: |
| CPU (% of one logical core) | 29.54 | 4.46 | 14.16 |
| Distinct animation updates per second | 18.40 | 29.24 | 28.99 |
| Unique resident memory (MiB) | 153.4 | 62.0 | 142.3 |
| Dedicated GPU memory (MiB) | 144.2 | 130.1 | 273.6 |
| Video encode engine (%) | 5.50 | 8.43 | 7.43 |
| 3D engine (%) | 1.64 | 0.48 | 0.80 |
| Worker write throughput (MiB/s) | 263.04 | 0.20 | 0.00 |
| CPU range across three trials (%) | 27.98–31.89 | 3.90–5.80 | 9.26–14.62 |

All nine replays decoded with audible target audio and forward-moving frame numbers. The largest audio/video duration difference was 19 ms. The CPU percentage is the recorder and its running helpers' CPU time divided by wall time. One fully busy logical core is 100%. Memory is the process tree's unique resident memory at the end of the sample. Worker writes include pipes and files for the main recorder process. GSM spools compressed segments to disk and OBS buffers in memory. Windows GPU counters attribute engine utilization and dedicated memory to the recorder and its helpers. The game, desktop compositor and clip verification are outside the measurements.

## Recording settings and checks

- All three modes used NVIDIA AV1, P4 low latency, target quality 23, a 20 Mbit/s cap, a two-second GOP, and no B-frames or lookahead. OBS used Windows Graphics Capture, process audio, a hidden preview, and single-pass encoding. The harness checks its encoder log for the requested preset, target quality and bitrate cap. [OBS NVENC settings](https://github.com/obsproject/obs-studio/blob/33.0.1/plugins/obs-nvenc/nvenc-properties.c)
- Each trial ran one recorder, warmed up for two seconds, sampled for 14 seconds, and then saved a replay. Recorder order rotated between rounds. GSM saved the last six seconds, including the open segment. OBS saved its available buffer. The requested buffer capacity was 900 seconds.
- FFmpeg decoded every saved video and audio stream. The harness read the painted frame counter over the final four seconds of each clip, checked for backward movement, verified the tone was audible, and checked audio/video duration agreement to 100 ms. Repeated pictures reduce the measured update rate even if the container declares 30 fps.
- These are short steady-state capture measurements for one animated workload. Clip export, game frame time and sustained disk use over a full buffer were outside the measurement window.

## How to reproduce

Run on Windows from the repository root with Python 3.10+, pywin32, psutil, an AV1-capable NVIDIA GPU, the GSM FFmpeg distribution and portable OBS. The harness creates its own OBS profile and replay directory for every trial.

```powershell
cargo build --locked -p gsm-replay
python scripts/benchmark_replay_motion.py --seconds 14 --rounds 3 --modes obs gpu pipe
```

The script locates the debug worker through Cargo. Use `--worker`, `--ffmpeg`, or `--obs` for other installations. The `pipe` mode sets `GSM_REPLAY_DISABLE_DIRECT_GPU=1` for that worker only. The direct mode requires the worker to report `video_transport=d3d11-nvenc`. [Benchmark script](../../scripts/benchmark_replay_motion.py)

Run the held-window regression separately with `python scripts/benchmark_replay_motion.py --check-still-resize`. It resizes a cropped window, holds a single picture, saves a 2.5-second replay, and checks the decoded duration, source colors and black side padding. Additional live checks covered full-source OCR, minimize/restore with target audio, fractional replay saves, Magpie presentation rebinding, source loss and longplay finalization.

## Capture path

Windows Graphics Capture supplies D3D11 textures. The recorder draws the selected client area onto an NVENC-registered texture with GPU crop, scaling and padding. Compressed AV1 packets enter the rolling buffer. OCR and screenshot requests can read pixels back on demand. Windows window capture tries an actual encoded frame at startup and uses the existing FFmpeg path if the direct backend is unavailable. The native backend loads NVENC from the installed NVIDIA driver and builds against the pinned 12.1.14.0 interface. [NVENC header and license](https://github.com/FFmpeg/nv-codec-headers/blob/n12.1.14.0/include/ffnvcodec/nvEncodeAPI.h)
