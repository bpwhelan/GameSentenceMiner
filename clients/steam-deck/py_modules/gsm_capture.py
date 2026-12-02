"""Capture the game's Gamescope surface and send live FLV to the approved desktop."""
import asyncio
from contextlib import suppress
import os
from pathlib import Path
import tempfile


def session_environment():
    env = dict(os.environ)
    # Decky's bundled libraries belong to its Python process. Use the OS libraries for SteamOS tools.
    env.pop("LD_LIBRARY_PATH", None)
    if "LD_LIBRARY_PATH_ORIG" in env:
        env["LD_LIBRARY_PATH"] = env["LD_LIBRARY_PATH_ORIG"]
    runtime = Path("/run/user") / str(os.getuid())
    env.update(XDG_RUNTIME_DIR=str(runtime), PULSE_SERVER=f"unix:{runtime}/pulse/native")
    gamescope = runtime / "gamescope-environment"
    if gamescope.is_file():
        for line in gamescope.read_text().splitlines():
            name, _, value = line.partition("=")
            if name in {"DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY"}:
                env[name] = value
    env.setdefault("DISPLAY", ":0")
    return env


async def reap(process):
    if process is None or process.returncode is not None:
        return
    with suppress(ProcessLookupError):
        process.terminate()
    try:
        await asyncio.wait_for(process.wait(), 2)
    except asyncio.TimeoutError:
        with suppress(ProcessLookupError):
            process.kill()
        await process.wait()


FFMPEG = "/usr/bin/ffmpeg"
PACTL = "/usr/bin/pactl"


async def playback_monitor(env):
    # FFmpeg needs an actual source name. PulseAudio's default source can be the microphone.
    proc = await asyncio.create_subprocess_exec(
        PACTL, "get-default-sink", env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        name, _ = await asyncio.wait_for(proc.communicate(), 4)
        if proc.returncode or not name.strip():
            raise RuntimeError("Could not find the Deck’s playback audio output.")
        return name.decode().strip() + ".monitor"
    finally:
        await reap(proc)


async def encoder(env):
    for node in sorted(Path("/dev/dri").glob("renderD*")):
        proc = await asyncio.create_subprocess_exec(
            FFMPEG, "-nostdin", "-v", "error", "-vaapi_device", str(node),
            "-f", "lavfi", "-i", "color=s=128x128", "-frames:v", "1",
            "-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-f", "null", "-",
            env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            if await asyncio.wait_for(proc.wait(), 4) == 0:
                return str(node)
        except asyncio.TimeoutError:
            pass
        finally:
            await reap(proc)
    return None


def encode_args(device, monitor):
    size = "setpts=PTS-STARTPTS,scale=w='trunc(min(1280,iw)/2)*2':h=-2"
    video = (["-vf", size + ",format=nv12,hwupload", "-c:v", "h264_vaapi"]
             if device else ["-vf", size + ",format=yuv420p", "-c:v", "libx264",
                             "-preset", "ultrafast", "-tune", "zerolatency", "-threads", "3"])
    return [
        FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error",
        *(["-vaapi_device", device] if device else []),
        "-thread_queue_size", "3", "-probesize", "32", "-analyzeduration", "0",
        "-f", "image2pipe", "-framerate", "30", "-c:v", "pam", "-use_wallclock_as_timestamps", "1", "-i", "pipe:0",
        "-thread_queue_size", "8", "-f", "pulse", "-fragment_size", "3840",
        "-sample_rate", "48000", "-channels", "2", "-i", monitor,
        "-map", "0:v", "-map", "1:a", *video, "-bf", "0", "-g", "30", "-b:v", "5M",
        # The AAC encoder emits its first packet 1024 samples before the input PTS.
        # Anchor both tracks at zero even if the first audio read arrives after a video packet.
        "-fps_mode", "vfr", "-af", "asetpts=(N+1024)/SR/TB", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
        "-max_interleave_delta", "50000", "-flush_packets", "1",
        "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1",
    ]


async def send_media(binary, app_id, env, device, reader, writer, ready):
    monitor = await playback_monitor(env)
    read_fd, write_fd = os.pipe()
    source = mux = None
    with tempfile.TemporaryFile() as source_log, tempfile.TemporaryFile() as mux_log:
        try:
            source = await asyncio.create_subprocess_exec(
                str(binary), str(app_id), env=env, stdin=asyncio.subprocess.DEVNULL,
                stdout=write_fd, stderr=source_log,
            )
            mux = await asyncio.create_subprocess_exec(
                *encode_args(device, monitor), env=env, stdin=read_fd, stdout=asyncio.subprocess.PIPE, stderr=mux_log,
            )
        finally:
            os.close(read_fd)
            os.close(write_fd)
            if mux is None:
                await reap(source)

        async def pump():
            started = False
            while True:
                chunk = await asyncio.wait_for(mux.stdout.read(65536), 14)
                if not chunk:
                    for log in (source_log, mux_log):
                        log.seek(0)
                        detail = log.read(4096).decode(errors="replace").strip()
                        if detail:
                            raise RuntimeError(detail)
                    raise RuntimeError("Game capture ended.")
                writer.write(chunk)
                await asyncio.wait_for(writer.drain(), 5)
                if not started:
                    started = True
                    await ready()

        media = asyncio.create_task(pump())
        peer_closed = asyncio.create_task(reader.read(1))
        try:
            done, _ = await asyncio.wait((peer_closed, media), return_when=asyncio.FIRST_COMPLETED)
            if media in done:
                await media
            raise ConnectionError("The desktop ended sharing.")
        finally:
            for task in (media, peer_closed):
                task.cancel()
            await asyncio.gather(media, peer_closed, return_exceptions=True)
            # Drain stdout while stopping the encoder, even if the network closed mid-frame.
            drain = asyncio.create_task(mux.stdout.read())
            try:
                await asyncio.gather(reap(source), reap(mux))
            finally:
                await drain
