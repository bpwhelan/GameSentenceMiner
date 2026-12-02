import asyncio
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py_modules"))
import gsm_grips


def report(mask):
    return b"\x01\x00\x09\x40" + bytes(8) + mask.to_bytes(4, "little") + bytes(48)


class GripTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_gamepad_chord_edges_open_reader(self):
        read_fd, write_fd = os.pipe2(os.O_NONBLOCK)
        self.addCleanup(os.close, write_fd)
        hits = []
        with patch.object(gsm_grips, "controller", return_value=read_fd), gsm_grips.listen(lambda: hits.append(True)):
            for data in (report(0x200), report(0x600), report(0x600), bytes(64), report(0x400), report(0x600)):
                os.write(write_fd, data)
            await asyncio.sleep(0.03)
        self.assertEqual(len(hits), 2)
        self.assertIsNone(gsm_grips.upper_grips(report(0x600)[:16]))
        with self.assertRaises(OSError):
            os.fstat(read_fd)
