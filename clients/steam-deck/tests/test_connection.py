"""Run on Linux with python3 -m unittest discover -s tests (no Decky installation required)."""
import asyncio
import base64
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import AsyncMock, patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "py_modules")]
sys.modules.setdefault("decky", types.SimpleNamespace())
import decky
from gsm_connection import openssl
from main import Plugin


class ConnectionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        decky.DECKY_PLUGIN_SETTINGS_DIR = self.temp.name
        decky.DECKY_PLUGIN_DIR = str(ROOT)
        decky.emit = AsyncMock()
        self.plugin = Plugin()
        self.approved = asyncio.Event()
        self.ended = asyncio.Event()
        self.verified = asyncio.Queue()
        self.failures = []
        self.server = await asyncio.start_server(self.host, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]

    async def asyncTearDown(self):
        await self.plugin.stop()
        self.server.close()
        await self.server.wait_closed()
        self.assertEqual(self.failures, [])

    async def host(self, reader, writer):
        async def reply(data):
            writer.write(json.dumps({"ok": True, "data": data}).encode() + b"\n")
            await writer.drain()
        try:
            header = (await reader.readline()).rstrip(b"\n")
            fields = json.loads(header)
            self.assertEqual(fields["client"], "steam-deck")
            nonce = str(uuid.uuid4())
            await reply({"challenge": nonce})
            der = base64.b64decode(fields["publicKey"], validate=True)
            pub = Path(self.temp.name) / (nonce + ".pub")
            pub.write_bytes(openssl("pkey", "-pubin", "-inform", "DER", data=der))
            sig = pub.with_suffix(".sig")
            sig.write_bytes(base64.b64decode(await reader.readline()))
            proof = b"GSM Remote v2\n" + nonce.encode() + b"\n" + header
            self.assertIn(b"Verified OK", openssl("dgst", "-sha256", "-verify", pub, "-signature", sig, data=proof))
            await self.verified.put(fields)
            if fields["action"] == "pair":
                if not self.approved.is_set():
                    self.assertEqual(await reader.read(1), b"")
                    self.ended.set()
                    return
                await reply({"paired": True})
            elif fields["action"] == "stream":
                await reply({"format": "flv"})
                await reader.read()
                self.ended.set()
            elif fields["action"] == "feed":
                await reply({"lines": [{"id": "1", "text": "食べる"}]})
            elif fields["action"] == "snapshot":
                await reply({"width": 1280, "lines": [{"id": "frame/fixture/0", "text": "食べる"}]})
            elif fields["action"] == "dictionary":
                await reply({"reader": "hachidori", "results": [{"term": {"expression": "食べる"}}]})
            elif fields["action"] == "mine":
                self.assertEqual(fields["lineId"], "frame/fixture/0")
                await reply({"state": "added", "noteId": 123})
        except Exception as error:
            self.failures.append(str(error))
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_cancel_during_desktop_approval(self):
        result = await self.plugin.connect("127.0.0.1", self.port, "", "A:B", 10)
        self.assertEqual((result["phase"], result["game"]), ("pairing", "A B"))
        self.assertEqual((await asyncio.wait_for(self.verified.get(), 4))["device"], "Steam Deck")
        self.assertEqual((await self.plugin.stop())["phase"], "idle")
        await asyncio.wait_for(self.ended.wait(), 2)
        self.assertTrue(self.verified.empty())

    async def test_approval_starts_stream_and_reader_reuses_identity(self):
        self.approved.set()
        sharing = asyncio.Event()
        async def media(binary, app_id, env, device, reader, writer, ready):
            self.assertEqual(app_id, 123)
            await ready()
            sharing.set()
            await reader.read()
        with patch("main.encoder", new=AsyncMock(return_value=None)), patch("main.send_media", new=media):
            await self.plugin.connect("127.0.0.1", self.port, "", "言葉", 123)
            await asyncio.wait_for(sharing.wait(), 5)
            self.assertEqual((await self.plugin.status())["phase"], "sharing")
            restored = Plugin()
            self.assertEqual((await restored.feed())[0]["text"], "食べる")
            frame = await self.plugin.snapshot()
            self.assertEqual(frame["width"], 1280)
            found = await restored.dictionary("食べる。")
            self.assertEqual(found["results"][0]["term"]["expression"], "食べる")
            note = await restored.mine(frame["lines"][0]["id"], 0, "食べる。", found["reader"], 0, "食べる", "たべる")
            self.assertEqual(note["noteId"], 123)
            fields = [self.verified.get_nowait() for _ in range(6)]
            self.assertEqual([f["action"] for f in fields], ["pair", "stream", "feed", "snapshot", "dictionary", "mine"])
            self.assertEqual(fields[1]["format"], "flv")
            self.assertEqual(fields[2]["game"], "言葉")
            self.assertEqual(len({f["publicKey"] for f in fields}), 1)
            self.assertEqual((Path(self.temp.name) / "device.pem").stat().st_mode & 0o777, 0o600)
            await self.plugin.stop()
            await asyncio.wait_for(self.ended.wait(), 2)
