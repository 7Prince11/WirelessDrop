"""WirelessDrop's local HTTP receiver. Only the desktop can approve requests."""

import asyncio
import os
import socket
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath
from uuid import uuid4

from aiohttp import web

PORT = 8765
CHUNK_SIZE = 256 * 1024
DECISION_TIMEOUT = 120
UPLOAD_START_TIMEOUT = 30
UPLOAD_IDLE_TIMEOUT = 30
ACTIVE = {"pending", "accepted", "receiving"}


def safe_filename(name: str) -> str:
    # Strip directory components and Windows-invalid names, including device aliases.
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1]
    leaf = "".join(
        "_" if ord(char) < 32 or char in '<>:"|?*' else char for char in leaf
    ).strip(" .")
    if not leaf:
        return "received-file"
    if PureWindowsPath(leaf).is_reserved():
        leaf = "_" + leaf
    # Leave room for a duplicate suffix, counting UTF-16 units as Windows does.
    if len(leaf.encode("utf-16-le")) > 400:
        suffix = Path(leaf).suffix
        extension = suffix if len(suffix.encode("utf-16-le")) <= 60 else ""
        stem = leaf[:-len(extension)] if extension else leaf
        budget = 400 - len(extension.encode("utf-16-le"))
        leaf = stem.encode("utf-16-le")[:budget].decode("utf-16-le", "ignore") + extension
    return leaf


@dataclass
class Transfer:
    id: str
    name: str
    sender: str
    size: int | None
    deadline: float
    status: str = "pending"
    received: int = 0
    saved_name: str | None = None
    message: str | None = None

    def update(self, status: str, message: str | None = None):
        self.status = status
        self.message = message

    def snapshot(self):
        return {
            "id": self.id,
            "name": self.name,
            "sender": self.sender,
            "size": self.size,
            "status": self.status,
            "received": self.received,
            "savedName": self.saved_name,
            "message": self.message,
        }


def respond(data, status=200):
    return web.json_response(data, status=status, headers={"Cache-Control": "no-store"})


def error(message, status):
    return respond({"message": message}, status)


class Receiver:
    def __init__(self, folder: Path, device_name: str | None = None):
        self.folder = folder
        self.device_name = device_name or socket.gethostname()
        self.transfer: Transfer | None = None

    def create_app(self):
        # The JSON endpoints use aiohttp's default metadata limit. The upload
        # reads request.content directly with a bounded buffer.
        app = web.Application()
        app.router.add_get("/", self.status)
        app.router.add_post("/transfers", self.request_transfer)
        app.router.add_get("/transfers/{id}", self.transfer_status)
        app.router.add_delete("/transfers/{id}", self.cancel)
        app.router.add_put("/transfers/{id}", self.receive_file)
        return app

    def current(self):
        transfer = self.transfer
        if transfer and transfer.status in {"pending", "accepted"}:
            if time.monotonic() >= transfer.deadline:
                transfer.update("expired", "The transfer request timed out.")
        return transfer

    def decide(self, transfer_id: str, accepted: bool):
        transfer = self.current()
        if transfer and transfer.id == transfer_id and transfer.status == "pending":
            if accepted:
                transfer.deadline = time.monotonic() + UPLOAD_START_TIMEOUT
                transfer.update("accepted")
            else:
                transfer.update("declined", "The PC declined this transfer.")

    def find(self, request):
        transfer = self.current()
        if transfer and transfer.id == request.match_info["id"]:
            return transfer
        return None

    async def status(self, request):
        transfer = self.current()
        return respond({
            "app": "WirelessDrop",
            "device": self.device_name,
            "status": "busy" if transfer and transfer.status in ACTIVE else "ready",
            "protocol": 1,
        })

    async def request_transfer(self, request):
        if request.content_type != "application/json":
            return error("Expected transfer details as JSON.", 415)
        try:
            data = await request.json()
            name = data["name"]
            sender = data["sender"]
            size = data.get("size")
            if not isinstance(name, str) or not name.strip():
                raise ValueError
            if not isinstance(sender, str) or not sender.strip():
                raise ValueError
            if size is not None and (type(size) is not int or size < 0):
                raise ValueError
            name = safe_filename(name)
            sender = " ".join(sender.split())[:100]
        except (ValueError, TypeError, KeyError):
            return error("Invalid transfer details.", 400)

        transfer = self.current()
        if transfer and transfer.status in ACTIVE:
            return error("This PC is already handling a transfer.", 409)
        self.transfer = Transfer(
            uuid4().hex, name, sender, size, time.monotonic() + DECISION_TIMEOUT
        )
        return respond(self.transfer.snapshot(), 201)

    async def transfer_status(self, request):
        transfer = self.find(request)
        if transfer:
            return respond(transfer.snapshot())
        return error("This request is no longer available.", 404)

    async def cancel(self, request):
        transfer = self.find(request)
        if not transfer:
            return error("This request is no longer available.", 404)
        if transfer.status in {"pending", "accepted"}:
            transfer.update("cancelled", "The phone cancelled this request.")
        return respond(transfer.snapshot())

    async def receive_file(self, request):
        transfer = self.find(request)
        if not transfer:
            return error("This request is no longer available.", 404)
        if transfer.status != "accepted":
            return error("This transfer has to be accepted on the PC first.", 409)
        if request.headers.get("Content-Encoding", "identity").lower() != "identity":
            return error("Send the original file bytes.", 415)

        transfer.update("receiving")
        partial = None
        try:
            expected = transfer.size
            if expected is None:
                expected = request.content_length
                transfer.size = expected
            elif request.content_length is not None and request.content_length != expected:
                raise ValueError("The uploaded file size differs from the request.")
            self.folder.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                dir=self.folder, prefix=".wirelessdrop-", suffix=".part", delete=False
            ) as output:
                partial = Path(output.name)
                while True:
                    async with asyncio.timeout(UPLOAD_IDLE_TIMEOUT):
                        chunk = await request.content.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    if expected is not None and transfer.received + len(chunk) > expected:
                        raise ValueError("The uploaded file size differs from the request.")
                    output.write(chunk)
                    transfer.received += len(chunk)
            if expected is not None and transfer.received != expected:
                raise ValueError("The transfer ended before the whole file arrived.")

            transfer.saved_name = self.save_file(partial, transfer.name)
            transfer.update("complete")
            return respond(transfer.snapshot())
        except TimeoutError:
            transfer.update("failed", "The file stopped arriving. Try sending it again.")
            return error(transfer.message, 408)
        except (ConnectionError, asyncio.CancelledError):
            transfer.update("failed", "The connection closed before the file arrived.")
            raise
        except ValueError as exc:
            transfer.update("failed", str(exc))
            return error(transfer.message, 400)
        except OSError:
            transfer.update("failed", "The PC could not save the file. Check the receive folder.")
            return error(transfer.message, 500)
        finally:
            if partial is not None:
                partial.unlink(missing_ok=True)

    def save_file(self, partial: Path, name: str) -> str:
        destination = self.folder / name
        counter = 1
        while True:
            try:
                # On Windows, rename is atomic and raises if the target exists.
                os.rename(partial, destination)
                return destination.name
            except FileExistsError:
                destination = self.folder / f"{Path(name).stem} ({counter}){Path(name).suffix}"
                counter += 1


if __name__ == "__main__":
    from desktop import main

    main()
