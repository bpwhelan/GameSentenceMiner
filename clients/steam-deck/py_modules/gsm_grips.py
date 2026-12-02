"""Read only the two upper back grips on the Deck's built-in gamepad interface."""
import asyncio
from contextlib import contextmanager
import os
from pathlib import Path


def upper_grips(report):
    # Valve's v1, type 9, 64-byte Deck HID report (SDL_hidapi_steamdeck.c).
    if len(report) != 64 or report[:4] != b"\x01\x00\x09\x40":
        return None
    buttons = int.from_bytes(report[12:16], "little")
    return (buttons & 0x600) == 0x600


def controller():
    for raw in Path("/sys/class/hidraw").glob("hidraw*"):
        try:
            hid = (raw / "device").resolve()
            if "HID_ID=0003:000028DE:00001205" not in (hid / "uevent").read_text().splitlines():
                continue
            if (hid.parent / "bInterfaceProtocol").read_text().strip() != "00":
                continue
            return os.open(Path("/dev") / raw.name, os.O_RDONLY | os.O_NONBLOCK)
        except OSError:
            continue
    return None


@contextmanager
def listen(open_reader):
    fd = controller()
    if fd is None:
        yield False
        return
    loop = asyncio.get_running_loop()
    pressed = False
    def on_report():
        nonlocal pressed
        try:
            report = os.read(fd, 64)
        except BlockingIOError:
            return
        except OSError:
            report = b""
        if not report:
            loop.remove_reader(fd)
            return
        down = upper_grips(report)
        if down is not None:
            if down and not pressed:
                open_reader()
            pressed = down

    try:
        loop.add_reader(fd, on_report)
        yield True
    finally:
        loop.remove_reader(fd)
        os.close(fd)
