"""The same signed LAN protocol used by GSM Remote for Android."""
import asyncio
import base64
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import uuid

from gsm_capture import session_environment


def atomic_write(path: Path, data: bytes):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        try:
            temp.write(data)
            temp.close()
            os.replace(temp.name, path)
        finally:
            Path(temp.name).unlink(missing_ok=True)


def openssl(*args, data=None):
    result = subprocess.run(
        ["/usr/bin/openssl", *args], input=data, capture_output=True, timeout=5, check=True, env=session_environment()
    )
    return result.stdout


class Identity:
    def __init__(self, directory):
        self.key = directory / "device.pem"
        self.lock = asyncio.Lock()
        self.public = None

    def load_key(self):
        if not self.key.exists():
            atomic_write(self.key, openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"))
        der = openssl("pkey", "-in", self.key, "-pubout", "-outform", "DER")
        return base64.b64encode(der).decode("ascii")

    async def public_key(self):
        async with self.lock:
            if self.public is None:
                self.public = await asyncio.to_thread(self.load_key)
            return self.public

    async def sign(self, challenge, header):
        if str(uuid.UUID(challenge)) != challenge:
            raise ValueError("Invalid challenge from GSM")
        message = b"GSM Remote v2\n" + challenge.encode("ascii") + b"\n" + header
        proof = await asyncio.to_thread(openssl, "dgst", "-sha256", "-sign", self.key, data=message)
        return base64.b64encode(proof)


async def response(reader, timeout):
    line = await asyncio.wait_for(reader.readline(), timeout)
    if not line.endswith(b"\n"):
        raise ConnectionError("GSM closed the connection")
    reply = json.loads(line)
    if not reply.get("ok"):
        raise ValueError(reply.get("error") or "GSM declined the request")
    return reply["data"]


@asynccontextmanager
async def request(host, identity, action, **fields):
    header = json.dumps(
        {"v": 2, "action": action, "client": "steam-deck", "publicKey": await identity.public_key(), **fields},
        ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8")
    reader, writer = await asyncio.wait_for(
        asyncio.open_connection(host["address"], host["port"], limit=2 * 1024 * 1024), 7
    )
    try:
        sock = writer.get_extra_info("socket")
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        writer.write(header + b"\n")
        await writer.drain()
        challenge = (await response(reader, 7))["challenge"]
        writer.write(await identity.sign(challenge, header) + b"\n")
        await writer.drain()
        data = await response(reader, {"pair": 95, "mine": 90}.get(action, 30))
        yield data, reader, writer
    finally:
        writer.close()
        try:
            await asyncio.wait_for(writer.wait_closed(), 2)
        except (OSError, TimeoutError):
            writer.transport.abort()
