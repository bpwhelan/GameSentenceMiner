import asyncio
import json
from pathlib import Path

import decky

from gsm_capture import encoder, send_media, session_environment
from gsm_connection import Identity, atomic_write, request
from gsm_grips import listen


def game_title(title):
    return "".join(" " if ch in '<>:"/\\|?*' or not ch.isprintable() else ch
                   for ch in title).strip()[:80].rstrip() or "Steam Deck"


class Plugin:
    def __init__(self):
        directory = Path(decky.DECKY_PLUGIN_SETTINGS_DIR)
        self.settings_file = directory / "host.json"
        self.settings = {"address": "", "port": 7279, "title": "", "game": ""}
        try:
            self.settings.update(json.loads(self.settings_file.read_text()))
        except FileNotFoundError:
            pass
        self.identity = Identity(directory)
        self.binary = Path(decky.DECKY_PLUGIN_DIR) / "bin" / "gsm-deck-capture"
        self.session = None
        self.phase = "idle"
        self.message = ""
        self.lock = asyncio.Lock()
        self.shortcut = False

    async def status(self):
        return {**self.settings, "phase": self.phase, "message": self.message, "shortcut": self.shortcut}

    async def _state(self, phase, message=""):
        self.phase, self.message = phase, message
        await decky.emit("status", await self.status())

    async def connect(self, address, port, title, game, app_id):
        address = address.strip()
        if not address or len(address) > 253 or any(c.isspace() for c in address):
            raise ValueError("Enter the GSM desktop address.")
        if not isinstance(port, int) or not 1 <= port <= 65535:
            raise ValueError("Enter a port between 1 and 65535.")
        if not isinstance(app_id, int) or not 0 < app_id <= 0xffffffff:
            raise ValueError("Launch a game in Gaming Mode first.")
        async with self.lock:
            if self.session is not None:
                return await self.status()
            settings = {"address": address, "port": port, "title": title.strip()[:80],
                        "game": game_title(title.strip() or game)}
            atomic_write(self.settings_file, json.dumps(settings, ensure_ascii=False).encode())
            self.settings = settings
            await self._state("pairing")
            self.session = asyncio.create_task(self._share(settings, app_id))
            return await self.status()

    async def _share(self, host, app_id):
        try:
            async with request(host, self.identity, "pair", device="Steam Deck"):
                pass
            await self._state("starting")
            env = session_environment()
            device = await encoder(env)
            async with request(host, self.identity, "stream", game=host["game"], format="flv") as (data, reader, writer):
                if data.get("format") != "flv":
                    raise RuntimeError("Update GSM desktop to receive low-latency streams.")
                def open_reader():
                    if self.phase == "sharing":
                        asyncio.create_task(decky.emit("open_reader"))
                with listen(open_reader) as self.shortcut:
                    await send_media(self.binary, app_id, env, device, reader, writer,
                                     lambda: self._state("sharing"))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            message = str(exc) or "The connection timed out. Check the game and desktop address."
            decky.logger.warning("Sharing ended: %s", message)
            await self._state("error", message)
        finally:
            self.shortcut = False
            self.session = None

    async def stop(self):
        async with self.lock:
            if self.session:
                self.session.cancel()
                await asyncio.gather(self.session, return_exceptions=True)
                self.session = None
            await self._state("idle")
            return await self.status()

    async def feed(self):
        async with request(self.settings, self.identity, "feed", game=self.settings["game"]) as (result, _, _):
            return result["lines"]

    async def snapshot(self):
        if self.phase != "sharing":
            raise ValueError("Connect and share a game first.")
        async with request(self.settings, self.identity, "snapshot", game=self.settings["game"]) as (result, _, _):
            return result

    async def dictionary(self, text):
        async with request(self.settings, self.identity, "dictionary", text=text) as (result, _, _):
            return result

    async def mine(self, line_id, offset, text, reader, index, term, reading):
        async with request(self.settings, self.identity, "mine", game=self.settings["game"],
                           lineId=line_id, offset=offset, text=text, reader=reader,
                           index=index, term=term, reading=reading) as (result, _, _):
            return result

    async def _unload(self):
        if self.session:
            self.session.cancel()
            await asyncio.gather(self.session, return_exceptions=True)
