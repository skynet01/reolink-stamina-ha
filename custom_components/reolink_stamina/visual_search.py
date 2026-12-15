"""Send live detection snapshots to an optional, private visual index."""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import ipaddress
import logging
import time
from typing import Any

from aiohttp import ClientTimeout
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.util import dt as dt_util
from yarl import URL

from .cache import VodCache
from .const import STREAM_SUB
from .reolink_registry import async_get_host

_LOGGER = logging.getLogger(__name__)
CONF_SEARCH = "visual_search"
CONF_URL = "search_url"
CONF_TOKEN = "search_token"
LOCAL_URL = "http://local-stamina-search:8099"


def valid_endpoint(url: str, token: str) -> bool:
    """Require a bare HTTPS origin or a private LAN address for plain HTTP."""
    if not (
        32 <= len(token) <= 256 and token.isascii() and token.isprintable() and " " not in token
    ):
        return False
    if url == LOCAL_URL:
        return True
    try:
        origin = URL(url)
        if (
            not origin.host
            or origin.user is not None
            or origin.path != "/"
            or origin.query_string
            or origin.fragment
            or not origin.port
        ):
            return False
        if origin.scheme == "https":
            return True
        address = ipaddress.ip_address(origin.host)
        return origin.scheme == "http" and any(
            address in ipaddress.ip_network(network)
            for network in (
                "10.0.0.0/8",
                "172.16.0.0/12",
                "192.168.0.0/16",
                "127.0.0.0/8",
                "fc00::/7",
                "::1/128",
            )
        )
    except (ValueError, UnicodeError):
        return False


def recording_windows(
    cache: VodCache, stream: str, ids: list[str], cameras: set[str]
) -> list[dict[str, Any]]:
    """Resolve only real cached recordings on currently enabled channels."""
    wanted = set(ids)
    days = set()
    for event_id in wanted:
        camera, _, start_id = event_id.rpartition(":")
        if (
            camera not in cameras
            or len(start_id) != 14
            or not start_id.isascii()
            or not start_id.isdigit()
        ):
            continue
        try:
            date = dt.date.fromisoformat(start_id[:8])
        except ValueError:
            continue
        days.add((camera, date))
    windows = []
    for camera, date in days:
        entry_id, channel = camera.rsplit(":", 1)
        records = [
            record
            for inclusive in (True, False)
            if (record := cache.peek_day(entry_id, int(channel), stream, date, inclusive))
        ]
        for day in sorted(records, key=lambda record: record.fetched_at, reverse=True):
            for file in day.files:
                event_id = f"{camera}:{file['start_id']}"
                if event_id not in wanted:
                    continue
                start = dt_util.parse_datetime(file["start"])
                end = dt_util.parse_datetime(file["end"])
                if start is None or end is None:
                    continue
                first = int(dt_util.as_utc(start).timestamp())
                # Playback treats adjacent windows as half open. The index uses
                # inclusive whole seconds, so the boundary belongs to the next row.
                last = int(dt_util.as_utc(end).timestamp()) - 1
                if last < first:
                    continue
                wanted.remove(event_id)
                windows.append(
                    {
                        "id": event_id,
                        "camera": camera,
                        "start": first,
                        "end": last,
                    }
                )
    return windows


class VisualSearch:
    """Bound snapshot work independently of the recorder and the panel."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        """Keep the service token out of panel options and diagnostics."""
        self.hass = hass
        self.entry = entry
        self._active: set[str] = set()
        self._last: dict[str, float] = {}
        self._failed = False
        self._url = entry.options[CONF_URL].rstrip("/")
        self._token = entry.options[CONF_TOKEN]

    @callback
    def detection(self, camera: str) -> None:
        """Coalesce overlapping sensor triggers and drop work under load."""
        now = time.monotonic()
        if (
            camera in self._active
            or len(self._active) >= 6
            or now - self._last.get(camera, -10) < 5
        ):
            return
        self._last[camera] = now
        self._active.add(camera)
        self.entry.async_create_background_task(
            self.hass, self._capture(camera), name="stamina_detection_snapshot"
        )

    async def _capture(self, camera: str) -> None:
        try:
            entry_id, channel = camera.rsplit(":", 1)
            api = async_get_host(self.hass, entry_id).api
            async with asyncio.timeout(8):
                at = int(time.time())
                image = await api.get_snapshot(int(channel), stream=STREAM_SUB)
            if not image or len(image) > 4 * 1024 * 1024:
                return
            await self.post(
                "index",
                {"camera": camera, "at": at, "image": base64.b64encode(image).decode("ascii")},
            )
            self._failed = False
        except Exception:
            # Camera and HTTP errors can contain addresses or signed URLs.
            if not self._failed:
                _LOGGER.warning(
                    "Visual search missed a snapshot. Check the camera and index service"
                )
            self._failed = True
        finally:
            self._active.discard(camera)

    async def post(self, route: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Send a request without ever forwarding the credential on redirects."""
        async with async_get_clientsession(self.hass).post(
            f"{self._url}/{route}",
            json=payload,
            headers={"Authorization": f"Bearer {self._token}"},
            allow_redirects=False,
            timeout=ClientTimeout(total=135 if payload.get("verify") else 20, connect=5),
        ) as response:
            if response.status != 200:
                raise ValueError("Visual search service unavailable")
            return await response.json()
