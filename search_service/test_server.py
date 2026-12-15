"""Exercise the search service without cameras, model downloads or provider calls."""

from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Event
from time import time
from unittest import TestCase
from unittest.mock import patch

import numpy as np
from PIL import Image
from starlette.testclient import TestClient

from search_service.server import create_app

_TOKEN = "x" * 32
_HEADERS = {"authorization": f"Bearer {_TOKEN}"}


def _frame(at, color="red", camera="front"):
    raw = BytesIO()
    Image.new("RGB", (1024, 768), color).save(raw, "JPEG", exif=b"private")
    return {"at": at, "camera": camera, "image": b64encode(raw.getvalue()).decode()}


def _window(start, end, camera="front"):
    return {"id": f"{camera}:{start}", "camera": camera, "start": start, "end": end}


class SearchTest(TestCase):
    """Run authenticated and invalid requests through the actual ASGI routes."""

    def setUp(self):
        """Provide a deterministic color encoder and fresh storage."""
        self.folder = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(
            patch.dict(
                os.environ,
                STAMINA_SEARCH_TOKEN=_TOKEN,
                STAMINA_DATA_DIR=str(self.folder),
                STAMINA_RETENTION_DAYS="1",
            )
        )
        self.vision = self.enterContext(patch("search_service.server.Vision")).return_value
        model = self.enterContext(patch("search_service.server.Clip")).return_value
        model.image.side_effect = lambda img: np.array(img.getpixel((0, 0))) / 255
        model.text.return_value = np.array([1, 0, 0])
        self.client = self.enterContext(TestClient(create_app(), headers=_HEADERS))
        self.at = int(time()) - 100

    def _add(self, at, color="red", camera="front"):
        result = self.client.post("/index", json=_frame(at, color, camera))
        self.assertEqual(result.json(), {"indexed": True})

    def _search(self, windows, verify=False):
        return self.client.post(
            "/search", json={"query": "red", "windows": windows, "verify": verify}
        ).json()

    def test_status(self):
        """Only the paired client can check whether Cloudflare is configured."""
        self.vision.cloud_configured = True
        resp = self.client.post("/status", json={})
        self.assertEqual(resp.json(), {"cloud_configured": True})
        self.assertEqual(
            self.client.post("/status", headers={"Authorization": ""}).status_code, 401
        )
        self.vision.describe.assert_not_called()

    def test_invalid(self):
        """Require real credentials and reject oversized or malformed input without echoing it."""
        with patch.dict(os.environ, STAMINA_SEARCH_TOKEN="short"), self.assertRaises(ValueError):
            create_app()
        for path in ("/index", "/search"):
            response = self.client.post(path, headers={"authorization": "Bearer bad"})
            self.assertEqual(response.status_code, 401)
        result = self.client.post(
            "/index", json={"at": self.at, "camera": "front", "image": "secret"}
        )
        self.assertEqual(result.status_code, 400)
        self.assertNotIn("secret", result.text)
        self.assertEqual(
            self.client.post("/index", content=b"x" * (6 * 1024**2 + 1)).status_code, 413
        )
        self.assertEqual(self.client.post("/index", json=_frame(self.at - 86400)).status_code, 400)
        for windows in ([_window(1, 0)], [_window(1, 2)] * 2, [_window(1, 2)] * 5001):
            result = self.client.post("/search", json={"query": "red", "windows": windows})
            self.assertEqual(result.status_code, 400)

    def test_persistence_and_scope(self):
        """Choose the best frame per requested clip, enforce bounds and expire on restart."""
        t = self.at
        self._add(t, "blue")
        self._add(t + 1)
        self._add(t + 2, camera="back")
        self._add(t + 3)
        self._add(t + 3, "blue")
        windows = [_window(t, t + 1), _window(t + 2, t + 2), _window(t + 3, t + 3)]
        self.client = self.enterContext(TestClient(create_app(), headers=_HEADERS))
        result = self._search(windows)
        self.assertEqual(result["indexed"], 2)
        self.assertEqual([m["at"] for m in result["matches"]], [t + 1, t + 3])
        self.assertEqual(result["provider"], "clip")
        self.vision.describe.assert_not_called()
        with patch("search_service.server.time", return_value=t + 86404):
            create_app()
        with closing(sqlite3.connect(self.folder / "frames.sqlite")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM frames").fetchone()[0], 0)

    def test_verification(self):
        """Bound captioning, strip metadata and preserve CLIP results through a provider error."""
        windows = []
        for t in range(self.at, self.at + 14):
            self._add(t)
            windows.append(_window(t, t))
        self.vision.describe.side_effect = [
            ("yes", "cloudflare"),
            RuntimeError(),
            ("yes", "ollama"),
        ]
        result = self._search(windows, True)
        self.assertEqual(result["indexed"], 14)
        self.assertEqual(len(result["matches"]), 12)
        self.assertEqual(result["provider"], "mixed")
        self.assertEqual(result["matches"][1]["provider"], "clip")
        self.assertEqual(self.vision.describe.call_count, 3)
        for call in self.vision.describe.call_args_list:
            with Image.open(BytesIO(call.args[1])) as image:
                self.assertEqual(image.size, (640, 480))
                self.assertNotIn("exif", image.info)

    def test_checked_ranking(self):
        """Explicit negatives fall below unchecked frames, which retain their order."""
        windows = []
        for t in range(self.at, self.at + 5):
            self._add(t)
            windows.append(_window(t, t))
        self.vision.describe.side_effect = [
            ("NO: Empty", "cloudflare"),
            ("MAYBE: Toy", "cloudflare"),
            ("YES: Truck", "cloudflare"),
        ]
        result = self._search(windows, True)
        self.assertEqual(
            [m["description"] for m in result["matches"]],
            ["YES: Truck", "MAYBE: Toy", "", "", "NO: Empty"],
        )

    def test_slow_verification(self):
        """Let writes and searches proceed when the captioner is busy."""
        started, release = Event(), Event()

        def describe(*args):
            started.set()
            release.wait(5)
            return "red", "ollama"

        self.vision.describe.side_effect = describe
        self._add(self.at)
        windows = [_window(self.at, self.at)]
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self._search, windows, True)
            try:
                self.assertTrue(started.wait(2))
                self._add(self.at + 1)
                self.assertEqual(self._search(windows, True)["provider"], "clip")
                self.assertFalse(future.done())
            finally:
                release.set()
            self.assertEqual(future.result()["provider"], "ollama")
