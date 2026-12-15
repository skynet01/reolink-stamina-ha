"""Serve a bounded local frame index, separate from Home Assistant and its Python environment."""

import asyncio
from base64 import b64decode
from contextlib import asynccontextmanager, closing, suppress
from hmac import compare_digest
from io import BytesIO
import logging
import os
from pathlib import Path
import sqlite3
from threading import Lock
from time import time
from typing import Annotated

import numpy as np
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .clip import Clip
from .vision import Vision

Camera = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Timestamp = Annotated[int, Field(ge=0, le=2**40)]


class _Payload(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class _Frame(_Payload):
    camera: Camera
    at: Timestamp
    image: str


class _Window(_Payload):
    id: str = Field(min_length=1, max_length=256)
    camera: Camera
    start: Timestamp
    end: Timestamp


class _Search(_Payload):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]
    windows: list[_Window] = Field(max_length=5000)
    verify: bool = False
    allow_cloud: bool = True


def _thumbnail(encoded: str) -> tuple[Image.Image, bytes]:
    try:
        raw = b64decode(encoded, validate=True)
        if len(raw) > 4 * 1024**2:
            raise HTTPException(413)
        with Image.open(BytesIO(raw), formats=["JPEG"]) as source:
            if source.width * source.height > 16_000_000:
                raise HTTPException(413)
            source.thumbnail((640, 640))
            image = source.convert("RGB")
        # Re-encoding also drops camera metadata before any external model sees the frame.
        image.info.clear()
        buffer = BytesIO()
        image.save(buffer, "JPEG", quality=80)
        return image, buffer.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise HTTPException(400, "Invalid JPEG") from error


def _verdict(match: dict) -> int:
    """Promote positive checks and keep uncertain matches above explicit rejections."""
    label, separator, _ = match["description"].partition(":")
    if match["provider"] != "cloudflare" or not separator:
        return 0
    return {"YES": 2, "MAYBE": 1, "NO": -1}.get(label.strip().upper(), 0)


class _Index:
    def __init__(self, path: Path, retention: int, model: Clip, vision: Vision):
        self.path = path
        self.retention = retention
        self.model = model
        self.vision = vision
        self.encoding = Lock()
        self.verifying = Lock()
        path.touch(mode=0o600, exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS frames (
                    camera TEXT NOT NULL, at INTEGER NOT NULL, vector BLOB NOT NULL,
                    jpeg BLOB NOT NULL, PRIMARY KEY(camera, at)
                );
                CREATE INDEX IF NOT EXISTS expiry ON frames(at);
            """)
        self.expire()

    def expire(self) -> None:
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("DELETE FROM frames WHERE at < ?", (int(time()) - self.retention,))

    def add(self, frame: _Frame) -> dict:
        now = int(time())
        if not now - self.retention <= frame.at <= now + 60:
            raise HTTPException(400, "Timestamp outside retention period")
        with self.encoding:
            image, jpeg = _thumbnail(frame.image)
            vector = self.model.image(image).astype("<f4").tobytes()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT OR REPLACE INTO frames VALUES (?, ?, ?, ?)",
                (frame.camera, frame.at, vector, jpeg),
            )
        return {"indexed": True}

    def search(self, request: _Search) -> dict:
        if len({w.id for w in request.windows}) != len(request.windows) or any(
            w.start > w.end for w in request.windows
        ):
            raise HTTPException(400, "Invalid windows")
        with self.encoding:
            query = self.model.text(request.query)

        cutoff = int(time()) - self.retention
        ranked = []
        with closing(sqlite3.connect(self.path)) as db:
            # Keep a single read snapshot so the top results refer to the same images we scored.
            db.execute("BEGIN")
            comparisons = 0
            for window in request.windows:
                rows = db.execute(
                    "SELECT at, vector FROM frames WHERE camera=? AND at BETWEEN ? AND ?",
                    (window.camera, max(window.start, cutoff), window.end),
                )
                best = None
                for at, vector in rows:
                    comparisons += 1
                    if comparisons > 100_000:
                        raise HTTPException(413, "Narrow the search range")
                    score = float(query @ np.frombuffer(vector, dtype="<f4"))
                    if best is None or score > best[0]:
                        best = (score, at, window.id, window.camera)
                if best:
                    ranked.append(best)
            top = sorted(ranked, reverse=True)[:12]
            frames = []
            if request.verify:
                frames = [
                    db.execute(
                        "SELECT jpeg FROM frames WHERE camera=? AND at=?", (camera, at)
                    ).fetchone()[0]
                    for _, at, _, camera in top[:3]
                ]
        matches = [
            {"id": key, "at": at, "score": score, "description": "", "provider": "clip"}
            for score, at, key, _ in top
        ]
        # A slow caption request must never hold a database transaction or block local search.
        if frames and self.verifying.acquire(blocking=False):
            try:
                for match, jpeg in zip(matches[:3], frames, strict=True):
                    try:
                        description, provider = self.vision.describe(
                            request.query, jpeg, request.allow_cloud
                        )
                    except Exception:
                        continue
                    match.update(description=description, provider=provider)
            finally:
                self.verifying.release()
        providers = {m["provider"] for m in matches[:3]}
        provider = "mixed" if len(providers) > 1 else next(iter(providers), "clip")
        # Stable sort keeps CLIP's order within each group, including unchecked frames.
        matches.sort(key=_verdict, reverse=True)
        return {"matches": matches, "indexed": len(ranked), "provider": provider}


async def _cleanup(index: _Index) -> None:
    while True:
        await asyncio.sleep(900)
        try:
            await asyncio.to_thread(index.expire)
        except sqlite3.Error:
            logging.getLogger(__name__).warning("Frame cleanup failed. Retrying in 15 minutes")


def create_app() -> Starlette:
    """Load models once and create the authenticated service."""
    token = os.getenv("STAMINA_SEARCH_TOKEN", "")
    if len(token) < 32 or not token.isascii() or not token.isprintable() or " " in token:
        raise ValueError("Set STAMINA_SEARCH_TOKEN to at least 32 non-space ASCII characters")
    retention = int(os.getenv("STAMINA_RETENTION_DAYS", "7"))
    if not 1 <= retention <= 30:
        raise ValueError("STAMINA_RETENTION_DAYS must be between 1 and 30")
    folder = Path(os.getenv("STAMINA_DATA_DIR", "/data"))
    folder.mkdir(mode=0o700, exist_ok=True, parents=True)
    index = _Index(folder / "frames.sqlite", retention * 86400, Clip(), Vision(folder))

    @asynccontextmanager
    async def lifespan(app):
        task = asyncio.create_task(_cleanup(index))
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def handle(request: Request):
        if not compare_digest(
            request.headers.get("authorization", "").encode(), f"Bearer {token}".encode()
        ):
            raise HTTPException(401)
        if request.url.path == "/status":
            return JSONResponse({"cloud_configured": index.vision.cloud_configured})
        body = bytearray()
        try:
            async with asyncio.timeout(15):
                async for chunk in request.stream():
                    if len(body) + len(chunk) > 6 * 1024**2:
                        raise HTTPException(413)
                    body.extend(chunk)
        except TimeoutError as error:
            raise HTTPException(408) from error
        try:
            if request.url.path == "/index":
                result = await asyncio.to_thread(index.add, _Frame.model_validate_json(body))
            else:
                result = await asyncio.to_thread(index.search, _Search.model_validate_json(body))
        except ValidationError as error:
            raise HTTPException(400, "Invalid request") from error
        return JSONResponse(result)

    return Starlette(
        routes=[Route(path, handle, methods=["POST"]) for path in ("/index", "/search", "/status")],
        lifespan=lifespan,
    )
