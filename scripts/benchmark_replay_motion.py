"""Compare Windows replay transports and portable OBS with the same numbered animation.

Run with Python, pywin32 and psutil. Pass --help for paths. The OBS profile and
replay files live in a temporary directory. The user's OBS settings stay separate.
"""

import argparse
import configparser
import contextlib
import itertools
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

import psutil
import win32api
import win32con as wc
import win32gui as gui

TITLE = "GSM replay motion benchmark"
CLASS = "GsmReplayMotionBenchmark"
SIZE = (1280, 720)
RATE = 30
PRESENT_RATE = 60
FLAGS = subprocess.CREATE_NO_WINDOW


def fixture(directory, still):
    import winsound

    tone = directory / "tone.wav"
    with wave.open(str(tone), "wb") as wav:
        wav.setparams((1, 2, 48000, 48000, "NONE", ""))
        wav.writeframes(
            b"".join(
                struct.pack("<h", round(4096 * math.sin(i * math.tau * 440 / 48000)))
                for i in range(48000)
            )
        )
    winsound.PlaySound(
        str(tone), winsound.SND_FILENAME | winsound.SND_ASYNC | winsound.SND_LOOP
    )
    began = time.perf_counter()

    def paint(hwnd, msg, wp, lp):
        if msg != wc.WM_PAINT:
            return gui.DefWindowProc(hwnd, msg, wp, lp)
        dc, update = gui.BeginPaint(hwnd)
        mem = gui.CreateCompatibleDC(dc)
        bmp = gui.CreateCompatibleBitmap(dc, *SIZE)
        original = gui.SelectObject(mem, bmp)

        def fill(rect, rgb):
            brush = gui.CreateSolidBrush(win32api.RGB(*rgb))
            gui.FillRect(mem, rect, brush)
            gui.DeleteObject(brush)

        frame = 0 if still else int((time.perf_counter() - began) * PRESENT_RATE) % 4096
        for j in range(12):
            fill(
                (0, 60 * j, SIZE[0], 60 * (j + 1)),
                (
                    (frame * 2 + j * 17) % 256,
                    (frame + j * 31) % 256,
                    (j * 71 - frame) % 256,
                ),
            )
            level = 240 if frame & (1 << j) else 16
            fill((j * 100, 0, (j + 1) * 100, 40), (level,) * 3)
        gui.BitBlt(dc, 0, 0, *SIZE, mem, 0, 0, wc.SRCCOPY)
        gui.SelectObject(mem, original)
        gui.DeleteObject(bmp)
        gui.DeleteDC(mem)
        gui.EndPaint(hwnd, update)
        return 0

    cls = gui.WNDCLASS()
    cls.hInstance = win32api.GetModuleHandle(None)
    cls.lpszClassName, cls.lpfnWndProc = CLASS, paint
    gui.RegisterClass(cls)
    hwnd = gui.CreateWindowEx(
        wc.WS_EX_NOACTIVATE,
        CLASS,
        TITLE,
        wc.WS_POPUP,
        50,
        90,
        *SIZE,
        0,
        0,
        cls.hInstance,
        None,
    )
    gui.SetWindowPos(
        hwnd, wc.HWND_BOTTOM, 50, 90, *SIZE, wc.SWP_NOACTIVATE | wc.SWP_SHOWWINDOW
    )
    (directory / "hwnd").write_text(str(hwnd))
    last = -1
    while not (directory / "done").exists():
        n = 0 if still else int((time.perf_counter() - began) * PRESENT_RATE)
        if n != last:
            gui.InvalidateRect(hwnd, None, False)
            gui.UpdateWindow(hwnd)
            last = n
        gui.PumpWaitingMessages()
        time.sleep(0.002)
    gui.DestroyWindow(hwnd)


def measure(pid, seconds):
    import win32pdh as pdh
    import win32process

    root = psutil.Process(pid)
    group = [root, *root.children(recursive=True)]
    # A startup helper can exit during the trial. Its open handle keeps its
    # final CPU counters available without confusing it with a recycled PID.
    handles = []
    for process in group:
        try:
            handles.append(win32api.OpenProcess(0x1000, False, process.pid))
        except win32api.error:
            continue
    pids = {p.pid for p in group}
    query = pdh.OpenQuery()
    counters = []
    for obj, counter in [
        ("GPU Engine", "Utilization Percentage"),
        ("GPU Process Memory", "Dedicated Usage"),
    ]:
        for instance in set(
            pdh.EnumObjectItems(None, None, obj, pdh.PERF_DETAIL_WIZARD)[1]
        ):
            if (
                not instance.startswith("pid_")
                or int(instance.split("_")[1]) not in pids
            ):
                continue
            kind = (
                instance.split("_engtype_")[-1]
                if obj == "GPU Engine"
                else "dedicated_bytes"
            )
            if kind not in {"VideoEncode", "Copy", "3D", "dedicated_bytes"}:
                continue
            path = pdh.MakeCounterPath((None, obj, instance, None, -1, counter))
            counters.append((kind, pdh.AddCounter(query, path)))

    def cpu():
        times = [win32process.GetProcessTimes(h) for h in handles]
        return sum(t["UserTime"] + t["KernelTime"] for t in times) / 10_000_000

    start_cpu, start_bytes, start = (
        cpu(),
        root.io_counters().write_bytes,
        time.perf_counter(),
    )
    pdh.CollectQueryData(query)
    try:
        time.sleep(seconds)
        pdh.CollectQueryData(query)
        gpu = {}
        for kind, handle in counters:
            try:
                value = pdh.GetFormattedCounterValue(handle, pdh.PDH_FMT_DOUBLE)[1]
            except pdh.error:
                continue
            gpu[kind] = gpu.get(kind, 0) + value
    finally:
        pdh.CloseQuery(query)
    elapsed = time.perf_counter() - start
    used_cpu = cpu() - start_cpu
    for h in handles:
        h.Close()
    resident = 0
    for p in group:
        try:
            resident += p.memory_full_info().uss
        except psutil.NoSuchProcess:
            pass
    return {
        "cpu_core_pct": round(100 * used_cpu / elapsed, 2),
        "worker_write_mib_s": round(
            (root.io_counters().write_bytes - start_bytes) / elapsed / 2**20, 2
        ),
        "private_mib": round(resident / 2**20, 1),
        "gpu_engine_pct": {
            k: round(v, 2) for k, v in gpu.items() if k != "dedicated_bytes"
        },
        "dedicated_gpu_mib": round(gpu.get("dedicated_bytes", 0) / 2**20, 1),
    }


def inspect_clip(ffmpeg, path):
    # Decode onto the same 30 Hz playback clock, sampling each counter bit.
    # Stream metadata alone cannot distinguish repeated frames from motion.
    probe = json.loads(
        subprocess.check_output(
            [
                str(ffmpeg.with_name("ffprobe.exe")),
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name,width,height,duration:format=duration",
                "-of",
                "json",
                str(path),
            ]
        )
    )
    video = next(s for s in probe["streams"] if s["codec_type"] == "video")
    next(s for s in probe["streams"] if s["codec_type"] == "audio")
    assert [video["width"], video["height"]] == [2560, 1440] and video[
        "codec_name"
    ] == "av1", video
    cmd = [str(ffmpeg), "-v", "error", "-xerror", "-i", str(path)]
    pixels = subprocess.check_output(
        cmd
        + [
            "-an",
            "-vf",
            "fps=30,crop=2400:80:0:0,scale=12:1:flags=neighbor",
            "-pix_fmt",
            "gray",
            "-f",
            "rawvideo",
            "-",
        ]
    )
    ids = [
        sum((v > 128) << j for j, v in enumerate(pixels[i : i + 12]))
        for i in range(0, len(pixels), 12)
    ]
    assert len(ids) > 30
    # Compare the same final four seconds, excluding OBS startup and GSM's
    # partial-GOP export. The duration below is still for the whole file.
    tail = ids[-4 * RATE :]
    deltas = [(b - a) % 4096 for a, b in itertools.pairwise(tail)]
    assert sum(0 < d < 16 for d in deltas) > len(tail) / 4, (
        "Expected the numbered window in the saved video"
    )
    pcm = subprocess.check_output(
        cmd + ["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]
    )
    peak = max(abs(s[0]) for s in struct.iter_unpack("<h", pcm))
    assert peak > 500, "Missing target audio"
    assert all(d < 2048 for d in deltas), "Frame numbers went backwards"
    assert abs(len(pcm) / 16000 - len(ids) / RATE) < 0.1, (
        "Audio/video duration mismatch"
    )
    return {
        "changes_per_s": round(sum(0 < d < 16 for d in deltas) * 30 / len(deltas), 2),
        "backwards": sum(d > 2048 for d in deltas),
        "frames": len(ids),
        "audio_seconds": round(len(pcm) / 16000, 3),
        "video_seconds": round(len(ids) / 30, 3),
    }


@contextlib.contextmanager
def recording_worker(args, mode):
    env = os.environ.copy()
    env.pop("GSM_REPLAY_DISABLE_DIRECT_GPU", None)
    if mode == "pipe":
        env["GSM_REPLAY_DISABLE_DIRECT_GPU"] = "1"
    p = subprocess.Popen(
        [str(args.worker)],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf8",
        creationflags=FLAGS,
    )

    def call(method, **params):
        p.stdin.write(json.dumps({"id": 1, "method": method, "params": params}) + "\n")
        p.stdin.flush()
        reply = json.loads(p.stdout.readline())
        if "error" in reply:
            raise RuntimeError(reply)
        return reply["result"]

    try:
        yield p, call
    finally:
        p.stdin.close()
        try:
            p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def gsm(args, mode, directory, hwnd, target_pid):
    with recording_worker(args, mode) as (p, call):
        start = call(
            "start",
            source_id=f"windows:window:0x{hwnd:X}:{target_pid}",
            fps=30,
            presentation_canvas=[2560, 1440],
            crf=23,
            audio=True,
            replay_seconds=900,
            ffmpeg=str(args.ffmpeg),
            directory=str(directory),
        )
        print("Started", start["video_transport"], start["video_encoder"], flush=True)
        assert (
            start["video_transport"]
            == {"gpu": "d3d11-nvenc", "pipe": "rgba-pipe"}[mode]
        ), start
        time.sleep(2)
        result = measure(p.pid, args.seconds)
        path = directory / "gsm.mp4"
        call("save", path=str(path), seconds=min(6, args.seconds))
        st = call("status")
        assert st["running"] and not st["error"], st
        call("stop")
        return {**result, **inspect_clip(args.ffmpeg, path)}


def check_still_resize(args, directory, hwnd, target_pid):
    # A window can resize once and stop redrawing. WGC must supply a fresh
    # picture, and the sparse rolling buffer must hold it through a live save.
    destination = directory / "held.mp4"
    with recording_worker(args, "gpu") as (_, call):
        start = call(
            "start",
            source_id=f"windows:window:0x{hwnd:X}:{target_pid}",
            ffmpeg=str(args.ffmpeg),
            directory=str(directory),
            audio=False,
            fps=RATE,
            presentation_canvas=[2560, 1440],
            crop={
                "x": 320,
                "y": 180,
                "width": 640,
                "height": 360,
                "reference_width": 1280,
                "reference_height": 720,
            },
        )
        assert start["video_transport"] == "d3d11-nvenc", start
        gui.SetWindowPos(hwnd, wc.HWND_BOTTOM, 50, 90, 960, 720, wc.SWP_NOACTIVATE)
        time.sleep(4.5)
        call("save", path=str(destination), seconds=2.5)
        call("stop")
    rgb = subprocess.check_output(
        [
            str(args.ffmpeg),
            "-v",
            "error",
            "-xerror",
            "-i",
            str(destination),
            "-vf",
            "fps=30,scale=128:72:flags=neighbor",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ]
    )
    frame_bytes = 128 * 72 * 3
    assert len(rgb) == 75 * frame_bytes, "Incorrect held-frame duration"
    for frame in (0, 25, 74):
        samples = [(5, 36, (0, 0, 0)), (120, 36, (0, 0, 0))]
        for j in range(3, 9):
            samples.append((64, 6 + 12 * (j - 3), (j * 17, j * 31 % 256, j * 71 % 256)))
        for x, y, expected in samples:
            offset = frame * frame_bytes + 3 * (y * 128 + x)
            actual = rgb[offset : offset + 3]
            assert max(abs(a - b) for a, b in zip(actual, expected)) <= 10, (
                frame,
                x,
                y,
                tuple(actual),
                expected,
            )
    print("Held-window resize, crop, colors, padding and replay duration passed.")


def obs(args, directory):
    import uuid

    # Hard-link only the immutable distribution. Every writable config file is
    # generated under this trial. Copy if temp and install are on different disks.
    def link(src, dst):
        try:
            os.link(src, dst)
        except OSError:
            shutil.copy2(src, dst)

    install = directory / "portable"
    for name in ("bin", "core", "data", "obs-plugins"):
        src = args.obs / name
        if src.exists():
            shutil.copytree(src, install / name, copy_function=link)
    (install / "portable_mode").touch()
    config = install / "config/obs-studio"
    profile = config / "basic/profiles/Motion"
    profile.mkdir(parents=True)
    scenes = config / "basic/scenes"
    scenes.mkdir()

    def ini(path, sections):
        obj = configparser.ConfigParser(interpolation=None)
        obj.optionxform = str
        obj.read_dict(sections)
        with path.open("w", encoding="utf8") as f:
            obj.write(f, space_around_delimiters=False)

    ini(
        config / "global.ini",
        {
            "General": {
                "EnableAutoUpdates": "false",
                "Pre33.0Migrated": "true",
                "LastVersion": "553648129",
            }
        },
    )
    ini(
        config / "user.ini",
        {
            "Basic": {
                "Profile": "Motion",
                "ProfileDir": "Motion",
                "SceneCollection": "Motion",
                "SceneCollectionFile": "Motion",
            },
            "BasicWindow": {
                "PreviewEnabled": "false",
                "SysTrayEnabled": "true",
                "SysTrayWhenStarted": "true",
            },
            "General": {
                "FirstRun": "true",
                "YtDockCleanupDone": "true",
                "ConfirmOnExit": "false",
                "Language": "en-US",
            },
        },
    )
    ini(
        profile / "basic.ini",
        {
            "General": {"Name": "Motion"},
            "Output": {"Mode": "Advanced"},
            "Video": {
                "BaseCX": 2560,
                "BaseCY": 1440,
                "OutputCX": 2560,
                "OutputCY": 1440,
                "FPSType": 0,
                "FPSCommon": 30,
            },
            "Audio": {"SampleRate": 48000, "ChannelSetup": "Stereo"},
            "AdvOut": {
                "RecEncoder": "obs_nvenc_av1_tex",
                "RecType": "Standard",
                "RecFilePath": str(directory),
                "RecFormat2": "mkv",
                "RecRB": "true",
                "RecRBTime": 900,
                "RecRBSize": 1024,
                "RecAudioEncoder": "ffmpeg_aac",
                "Track1Bitrate": 192,
                "RecTracks": 1,
            },
        },
    )
    (profile / "recordEncoder.json").write_text(
        json.dumps(
            {
                "rate_control": "CQVBR",
                "target_quality": 23,
                "max_bitrate": 20000,
                "adaptive_quantization": False,
                "preset": "p4",
                "tune": "ll",
                "bf": 0,
                "keyint_sec": 2,
                "lookahead": False,
                "multipass": "disabled",
            }
        )
    )
    lua = directory / "save.lua"
    flag = directory / "save"
    lua.write_text(
        f"""
obs = obslua
function poll()
    local f = io.open([==[{flag.as_posix()}]==], "rb")
    if f then
        f:close()
        obs.timer_remove(poll)
        obs.obs_frontend_replay_buffer_save()
    end
end
function script_load(settings) obs.timer_add(poll, 100) end
""",
        encoding="utf8",
    )
    window = f"{TITLE}:{CLASS}:{Path(sys.executable).name}"

    def source(kind, name, settings):
        return {
            "id": kind,
            "versioned_id": kind,
            "uuid": str(uuid.uuid4()),
            "name": name,
            "settings": settings,
            "enabled": True,
            "mixers": 255,
            "volume": 1.0,
        }

    vid = source(
        "window_capture",
        "Video",
        {
            "window": window,
            "method": 2,
            "priority": 0,
            "cursor": False,
            "client_area": True,
        },
    )
    aud = source(
        "wasapi_process_output_capture", "Audio", {"window": window, "priority": 0}
    )
    items = [
        {
            "name": s["name"],
            "source_uuid": s["uuid"],
            "id": i + 1,
            "visible": True,
            "align": 5,
            "pos": {"x": 0.0, "y": 0.0},
            "scale": {"x": 1.0, "y": 1.0},
            "bounds_type": 2,
            "bounds": {"x": 2560.0, "y": 1440.0},
        }
        for i, s in enumerate([vid, aud])
    ]
    scene = source("scene", "Motion", {"items": items, "id_counter": 2})
    (scenes / "Motion.json").write_text(
        json.dumps(
            {
                "name": "Motion",
                "current_scene": "Motion",
                "current_program_scene": "Motion",
                "resolution": {"x": 2560, "y": 1440},
                "scene_order": [{"name": "Motion"}],
                "sources": [vid, aud, scene],
                "modules": {"scripts-tool": [{"path": lua.as_posix(), "settings": {}}]},
            }
        )
    )
    ws = config / "plugin_config/obs-websocket"
    ws.mkdir(parents=True)
    (ws / "config.json").write_text('{"server_enabled":false}')
    bindir = install / "bin/64bit"
    p = subprocess.Popen(
        [
            str(bindir / "obs64.exe"),
            "--multi",
            "--portable",
            "--disable-updater",
            "--disable-shutdown-check",
            "--minimize-to-tray",
            "--profile",
            "Motion",
            "--collection",
            "Motion",
            "--scene",
            "Motion",
            "--startreplaybuffer",
        ],
        cwd=bindir,
        creationflags=FLAGS,
    )

    def logs():
        return "".join(
            f.read_text("utf-8", errors="replace")
            for f in (config / "logs").glob("*.txt")
        )

    try:
        for _ in range(180):
            if "Replay Buffer Start" in logs():
                break
            if p.poll() is not None:
                raise RuntimeError(logs()[-3000:])
            time.sleep(0.1)
        else:
            raise RuntimeError("OBS replay failed to start\n" + logs()[-3000:])
        settings = logs()
        for field, expected in [
            ("cq", "23"),
            ("max_bitrate", "20000"),
            ("preset", "p4"),
        ]:
            if not re.search(rf"\b{field}:\s+{expected}\b", settings, re.IGNORECASE):
                raise RuntimeError(
                    f"OBS did not confirm encoder setting {field}={expected}"
                )
        time.sleep(2)
        result = measure(p.pid, args.seconds)
        flag.touch()
        for _ in range(120):
            clips = list(directory.glob("*.mkv"))
            if clips and "saved to" in logs().lower():
                break
            time.sleep(0.1)
        if not clips:
            raise RuntimeError("OBS replay was not saved\n" + logs()[-3500:])
        return {**result, **inspect_clip(args.ffmpeg, clips[0])}
    finally:

        def close(hwnd, _):
            import win32process

            if win32process.GetWindowThreadProcessId(hwnd)[
                1
            ] == p.pid and gui.GetWindowText(hwnd):
                gui.PostMessage(hwnd, wc.WM_CLOSE, 0, 0)
            return True

        gui.EnumWindows(close, None)
        try:
            p.wait(8)
        except subprocess.TimeoutExpired:
            p.terminate()
            p.wait()


def main():
    base = Path(os.environ["APPDATA"]) / "GameSentenceMiner"
    ap = argparse.ArgumentParser()
    ap.add_argument("--worker", type=Path)
    ap.add_argument("--ffmpeg", type=Path, default=base / "ffmpeg/ffmpeg.exe")
    ap.add_argument("--obs", type=Path, default=base / "obs-studio")
    ap.add_argument("--seconds", type=float, default=12)
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument(
        "--check-still-resize",
        action="store_true",
        help="Run the held-window resize and decoded-color regression check.",
    )
    ap.add_argument(
        "--modes",
        nargs="+",
        choices=["gpu", "pipe", "obs"],
        default=["pipe", "gpu", "obs"],
    )
    ap.add_argument("--fixture", type=Path, help=argparse.SUPPRESS)
    args = ap.parse_args()
    if args.fixture:
        return fixture(args.fixture, args.check_still_resize)
    if args.worker is None:
        metadata = json.loads(
            subprocess.check_output(
                ["cargo", "metadata", "--no-deps", "--format-version", "1"]
            )
        )
        args.worker = Path(metadata["target_directory"]) / "debug/gsm-replay.exe"
    with tempfile.TemporaryDirectory(prefix="gsm-motion-") as tmp:
        root = Path(tmp)
        command = [sys.executable, __file__, "--fixture", str(root)]
        if args.check_still_resize:
            command.append("--check-still-resize")
        p = subprocess.Popen(command, creationflags=FLAGS)
        try:
            for _ in range(100):
                if (root / "hwnd").exists():
                    break
                if p.poll() is not None:
                    raise RuntimeError("Fixture exited")
                time.sleep(0.05)
            hwnd = int((root / "hwnd").read_text())
            if args.check_still_resize:
                return check_still_resize(args, root, hwnd, p.pid)
            for n in range(args.rounds):
                modes = (
                    args.modes[n % len(args.modes) :]
                    + args.modes[: n % len(args.modes)]
                )
                for mode in modes:
                    directory = root / f"{n}-{mode}"
                    directory.mkdir()
                    result = (
                        obs(args, directory)
                        if mode == "obs"
                        else gsm(args, mode, directory, hwnd, p.pid)
                    )
                    print(
                        json.dumps(dict(round=n + 1, mode=mode, **result)), flush=True
                    )
        finally:
            (root / "done").touch()
            try:
                p.wait(4)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()


if __name__ == "__main__":
    main()
