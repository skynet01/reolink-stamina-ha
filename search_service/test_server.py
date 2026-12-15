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


def _frame(at, color="red", camera="front", kinds=None):
    raw = BytesIO()
    Image.new("RGB", (1024, 768), color).save(raw, "JPEG", exif=b"private")
    frame = {"at": at, "camera": camera, "image": b64encode(raw.getvalue()).decode()}
    if kinds is not None:
        frame["kinds"] = kinds
    return frame


def _window(start, end, camera="front", detections=None):
    window = {"id": f"{camera}:{start}", "camera": camera, "start": start, "end": end}
    if detections is not None:
        window["detections"] = detections
    return window


def _axis(*values):
    """Place up to three values on the first axes of a 512-value vector."""
    return np.pad(np.array(values, dtype=np.float32), (0, 512 - len(values)))


def _encode(image):
    """Encode a whole frame and one crop by colour, so tests can reason about scores."""
    color = np.array(image.getpixel((0, 0))) / 255
    return np.stack([_axis(*color), _axis(*color * 0.5)])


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
        self.model = model = self.enterContext(patch("search_service.server.Clip")).return_value
        model.image.side_effect = _encode
        model.text.return_value = _axis(1)
        model.neutral.return_value = _axis()
        self.client = self.enterContext(TestClient(create_app(), headers=_HEADERS))
        self.at = int(time()) - 100

    def _add(self, at, color="red", camera="front", kinds=None):
        result = self.client.post("/index", json=_frame(at, color, camera, kinds))
        self.assertEqual(result.json(), {"indexed": True})

    def _search(self, windows, verify=False, query="red"):
        return self.client.post(
            "/search", json={"query": query, "windows": windows, "verify": verify}
        ).json()

    def test_status(self):
        """Only the paired client can check whether Cloudflare is configured."""
        self.vision.cloud_configured = True
        self.vision.daily_limit = 60
        resp = self.client.post("/status", json={})
        self.assertEqual(resp.json(), {"cloud_configured": True, "daily_limit": 60})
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
        # Too few frames to judge a match, so every result stays as before.
        self.assertFalse(result["judged"])
        self.assertTrue(all(m["confident"] for m in result["matches"]))
        self.vision.describe.assert_not_called()
        with patch("search_service.server.time", return_value=t + 86404):
            create_app()
        with closing(sqlite3.connect(self.folder / "frames.sqlite")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM frames").fetchone()[0], 0)

    def test_verification(self):
        """Check the top ten, strip metadata and preserve CLIP results through a provider error."""
        windows = []
        for t in range(self.at, self.at + 14):
            self._add(t)
            windows.append(_window(t, t))
        self.vision.describe.side_effect = [("yes", "cloudflare"), RuntimeError()] + [
            ("Yes, a red frame.", "ollama")
        ] * 8
        result = self._search(windows, True)
        self.assertEqual(result["indexed"], 14)
        self.assertEqual(len(result["matches"]), 14)
        self.assertEqual(result["provider"], "mixed")
        self.assertEqual(self.vision.describe.call_count, 10)
        self.assertEqual(sum(m["provider"] == "clip" for m in result["matches"]), 5)
        for call in self.vision.describe.call_args_list:
            with Image.open(BytesIO(call.args[1])) as image:
                self.assertEqual(image.size, (320, 240))
                self.assertNotIn("exif", image.info)

    def test_checked_ranking(self):
        """A yes from either model confirms a frame and a no rules it out."""
        windows = []
        for t in range(self.at, self.at + 5):
            self._add(t)
            windows.append(_window(t, t))
        self.vision.describe.side_effect = [
            ("NO: Empty", "cloudflare"),
            ("Maybe a toy", "cloudflare"),
            ("YES: Truck", "cloudflare"),
            ("no", "ollama"),
            ("Yes.", "ollama"),
        ]
        result = self._search(windows, True)
        self.assertEqual(
            [(m["description"], m["confident"]) for m in result["matches"]],
            [
                ("YES: Truck", True),
                ("Yes.", True),
                ("Maybe a toy", True),
                ("NO: Empty", False),
                ("no", False),
            ],
        )
        self.assertEqual(result["confident"], 3)

    def test_cutoff(self):
        """Judge each query against recent frames and say plainly when nothing stands out."""
        t = self.at - 50
        for offset in range(40):
            self._add(t + offset, (20 + offset % 7, 20, 30 + offset % 5))
        self._add(t + 40, "red")
        windows = [_window(t, t + 40)] + [_window(t + 41 + i, t + 41 + i) for i in range(3)]
        result = self._search([_window(t + i, t + i) for i in range(41)])
        self.assertTrue(result["judged"])
        self.assertEqual(result["confident"], 1)
        self.assertEqual(result["matches"][0]["at"], t + 40)
        self.assertTrue(result["matches"][0]["confident"])
        self.assertFalse(result["matches"][1]["confident"])
        self.assertEqual(len(result["matches"]), 6)
        self.assertEqual(self._search(windows)["indexed"], 1)
        # A query no frame resembles returns its closest frames, none of them confident.
        self.model.text.return_value = -_axis(1, 1, 1)
        result = self._search([_window(t + i, t + i) for i in range(41)], query="giraffe")
        self.assertTrue(result["judged"])
        self.assertEqual(result["confident"], 0)
        self.assertEqual(len(result["matches"]), 5)
        self.assertFalse(any(m["confident"] for m in result["matches"]))

    def test_labels(self):
        """Frames the camera labelled with the query's kind rank first, then by CLIP."""
        t = self.at
        self._add(t, "red", kinds=["person"])
        self._add(t + 1, (90, 0, 0), kinds=["vehicle", "vehicle"])
        self._add(t + 2, (60, 0, 0))
        windows = [_window(t + i, t + i) for i in range(3)]
        result = self._search(windows, query="red car")
        self.assertEqual([m["at"] for m in result["matches"]], [t + 1, t, t + 2])
        self.assertEqual(result["matches"][0]["kinds"], ["vehicle"])
        self.assertTrue(result["matches"][0]["label"])
        # A query without label words keeps the plain CLIP order.
        self.assertEqual([m["at"] for m in self._search(windows)["matches"]], [t, t + 1, t + 2])
        # Older frames take their kind from the journal spans Home Assistant sends.
        windows[2]["detections"] = [[t - 3, t + 4, "vehicle"], [t + 3, t + 9, "animal"]]
        result = self._search(windows, query="red car")
        self.assertEqual([m["at"] for m in result["matches"]], [t + 1, t + 2, t])
        self.assertEqual(result["matches"][1]["kinds"], ["vehicle"])
        # Within one recording, a labelled frame beats a closer unlabelled one.
        self._add(t + 5, "red")
        self._add(t + 6, (30, 0, 0), kinds=["animal"])
        result = self._search([_window(t + 5, t + 6)], query="red cat")
        self.assertEqual(result["matches"][0]["at"], t + 6)
        with closing(sqlite3.connect(self.folder / "frames.sqlite")) as db:
            self.assertEqual(
                db.execute("SELECT kinds FROM frames WHERE at=?", (t + 1,)).fetchone(),
                ("vehicle",),
            )
        bad = _frame(t + 7, kinds=["Vehicle; DROP"])
        self.assertEqual(self.client.post("/index", json=bad).status_code, 400)

    def test_migration(self):
        """Keep rows from the first schema, mark their kind unknown and re-embed them."""
        folder = self.folder / "old"
        folder.mkdir()
        self.enterContext(patch.dict(os.environ, STAMINA_DATA_DIR=str(folder)))
        path = folder / "frames.sqlite"
        raw = BytesIO()
        Image.new("RGB", (640, 360), "red").save(raw, "JPEG")
        with closing(sqlite3.connect(path)) as db, db:
            db.execute(
                "CREATE TABLE frames (camera TEXT NOT NULL, at INTEGER NOT NULL, "
                "vector BLOB NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY(camera, at))"
            )
            for at, jpeg in ((self.at, raw.getvalue()), (self.at + 1, b"broken")):
                vector = _axis(0.5).astype("<f4").tobytes()
                db.execute("INSERT INTO frames VALUES ('front', ?, ?, ?)", (at, vector, jpeg))
        app = create_app()
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(
                db.execute("SELECT kinds, layout FROM frames ORDER BY at").fetchall(),
                [("", 0), ("", 0)],
            )
        # Rows stay searchable in the old layout until the startup update reaches them.
        result = TestClient(app, headers=_HEADERS).post(
            "/search", json={"query": "red", "windows": [_window(self.at, self.at + 1)]}
        )
        self.assertEqual(result.json()["indexed"], 1)
        self.assertEqual(app.state.index.reembed(), 1)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(
                db.execute("SELECT at, kinds, layout, length(vector) FROM frames").fetchall(),
                [(self.at, "", 1, 2 * 512 * 2)],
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
