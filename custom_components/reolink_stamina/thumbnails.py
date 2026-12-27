"""Give every recording a small picture, taken from the recording itself.

AI search keeps a still of most detections, and the list shows those. That leaves out the
recordings no detection sensor fired for, and the detections that came too close together to
be photographed. Those pictures are taken here afterwards: a second or less of the low
resolution stream, one recording at a time. The recordings a camera makes around the clock,
in which nothing was detected, only get one if that is asked for or somebody looks at them.

A recorder serves only a few playbacks at once, so nothing is asked of it while somebody is
watching. What a panel is showing right now goes first, then the newest recordings.
"""

from __future__ import annotations

import asyncio
from base64 import b64encode
from contextlib import suppress
import datetime as dt
import logging
import time
from typing import Any

from aiohttp import ClientError
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.util import dt as dt_util

from .api.playback import _async_playback_target
from .api.relevance import _camera_names
from .cache import VodCache
from .ffmpeg import async_ffmpeg_binary
from .playback_route import (
    ROUTE_DOWNLOAD,
    ROUTE_ORDER_REALTIME,
    Recording,
    async_open_playback_stream,
    async_remembered_route,
    async_seconds_unwatched,
)
from .reolink_registry import async_get_host
from .restream.sessions import async_get_manager
from .search_settings import CONF_THUMB_ALL, CONF_THUMB_DAYS, CONF_THUMBS, DEFAULT_THUMB_DAYS
from .visual_search import UnknownRouteError, VisualSearch, recording_window
from .vod import is_continuous_day

_LOGGER = logging.getLogger(__name__)

# Let Home Assistant finish starting before asking recorders for anything.
START_DELAY = 90
# How often the newest recordings are looked through. A panel asking wakes it sooner.
PASS_SECONDS = 900
# How long after the last playback the recorder is left alone.
QUIET_SECONDS = 15
# A recorder needs a moment after a recording ends before it will play it.
SETTLE_SECONDS = 20
# Stills looked at for a recording without a detection. The search service keeps the one
# that shows something the others do not.
SAMPLES = 6
# Seconds after a detection began, by when whatever set it off has come into view.
LEAD = 2
# Enough for one keyframe of a 4K stream. The low resolution ones are about 50 KB.
MAX_BYTES = 4 * 1024**2
STILL_SECONDS = 10
ATTEMPTS = 2
# As many recordings as the search service answers for at once.
BATCH = 500
# A few screens of rows. What scrolled past longest ago is dropped first.
MAX_WANTED = 64


def keyframe_end(flv: bytes | bytearray) -> int | None:
    """Return where the first complete keyframe of an FLV stream ends, if it is there yet.

    A recorder starts at a keyframe and then sends at the speed of the recording. Handing
    ffmpeg exactly that much, rather than the open stream, is the difference between a
    quarter of a second and several.
    """
    at = 13  # the file header and the first back pointer
    while at + 16 <= len(flv):
        end = at + 15 + int.from_bytes(flv[at + 1 : at + 4], "big")
        if end > len(flv):
            return None
        first, second = flv[at + 11], flv[at + 12]
        # An extended header names coded frames 1 or 3. Otherwise 1 follows the codec, where
        # 0 is the decoder's configuration and not a picture.
        picture = first & 15 in (1, 3) if first & 0x80 else second == 1
        if picture and flv[at] & 0x1F == 9 and first >> 4 & 7 == 1:
            return end
        at = end
    return None


def still_seconds(file: dict[str, Any], length: float) -> list[int]:
    """Return the seconds into a recording worth looking at, one when it is known which."""
    last = max(0, int(length) - 2)
    fired = file.get("moments") or {}
    detected = [min(seconds) for kind, seconds in fired.items() if seconds and kind != "motion"]
    if detected:
        return [min(last, int(min(detected)) + LEAD)]
    motion = sorted(fired.get("motion") or [])
    if motion:
        step = max(1, len(motion) / SAMPLES)
        picked = [motion[int(index * step)] + LEAD for index in range(min(SAMPLES, len(motion)))]
    else:
        picked = [length * (index + 0.5) / SAMPLES for index in range(SAMPLES)]
    return sorted({min(last, int(second)) for second in picked})


class Thumbnails:
    """Fill in the pictures AI search does not have, while nobody is watching."""

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        search: VisualSearch,
        cache: VodCache,
        options: Any,
    ) -> None:
        """Read how far back to go. Nothing starts until `start`."""
        self.hass = hass
        self.entry = entry
        self.search = search
        self.cache = cache
        self.options = options
        # Switched off, none are made and those made before are not kept.
        wanted = entry.options.get(CONF_THUMBS)
        self.days = int(entry.options.get(CONF_THUMB_DAYS, DEFAULT_THUMB_DAYS)) if wanted else 0
        self.every = bool(entry.options.get(CONF_THUMB_ALL))
        self._supported = True
        # Whether the service crops the pictures to what set the camera off.
        self._zooms = False
        # Whether it can be told to leave a picture as it is.
        self._scenes = False
        self._wanted: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}
        self._failed: dict[str, int] = {}
        # Taken since this pass asked what was missing, because a panel wanted it sooner.
        self._taken: set[str] = set()
        # Which days have a picture for every recording, by when the day was last searched.
        self._complete: dict[tuple[str, dt.date, bool], float] = {}
        # When the newest recordings are looked through again.
        self._due = 0.0
        self._wake = asyncio.Event()

    @callback
    def start(self) -> None:
        """Work in the background until the entry unloads."""
        if self.days:
            self.entry.async_create_background_task(
                self.hass, self._run(), name="stamina_thumbnails"
            )

    async def pictures(
        self, windows: list[dict[str, Any]], *, images: bool = True, whole: bool = False
    ) -> list[dict[str, Any] | None] | None:
        """Return a picture per recording, or None for a service that keeps no pictures.

        `whole` asks for the scene as the camera saw it, where the list shows a close-up.
        """
        if not self._supported:
            return None
        try:
            result = await self.search.post(
                "thumbs",
                {
                    "windows": [
                        {key: window[key] for key in ("camera", "start", "end")}
                        for window in windows
                    ],
                    "keep_days": self.days,
                    "images": images,
                    # A service from before close-ups refuses fields it does not know.
                    **({"whole": True} if whole and self._zooms else {}),
                },
            )
        except UnknownRouteError:
            _LOGGER.info("Update the search service to get a picture for every recording")
            self._supported = False
            return None
        self._scenes = result.get("scenes") is True
        zooms = result.get("zoom") is True
        if zooms != self._zooms:
            # Updated since: what was complete before now has pictures to make again.
            self._zooms = zooms
            self._complete.clear()
        found = result["thumbs"]
        if not isinstance(found, list) or len(found) != len(windows):
            raise ValueError("Invalid visual search response")
        return found

    @callback
    def want(self, rows: list[tuple[dict[str, Any], dict[str, Any]]]) -> list[str]:
        """Put recordings somebody is looking at first. Return those that will get a picture."""
        coming = []
        for window, file in rows:
            if not self._possible(window):
                continue
            coming.append(window["id"])
            if window["end"] < time.time() - SETTLE_SECONDS:
                self._wanted.pop(window["id"], None)
                self._wanted[window["id"]] = window, file
        while len(self._wanted) > MAX_WANTED:
            del self._wanted[next(iter(self._wanted))]
        if self._wanted:
            self._wake.set()
        return coming

    @callback
    def _possible(self, window: dict[str, Any]) -> bool:
        """Whether there is any point in trying this recording."""
        return (
            self.days > 0
            and self._supported
            and window["start"] >= time.time() - self.days * 86400
            and self._failed.get(window["id"], 0) < ATTEMPTS
        )

    async def _run(self) -> None:
        await asyncio.sleep(START_DELAY)
        while self._supported:
            self._wake.clear()
            try:
                await self._serve_wanted()
                if time.monotonic() >= self._due:
                    self._due = time.monotonic() + PASS_SECONDS
                    await self._fill()
            except Exception:  # decoration, so the next pass is soon enough
                _LOGGER.debug("Could not fill in thumbnails, trying again later", exc_info=True)
            with suppress(TimeoutError):
                async with asyncio.timeout(max(1, self._due - time.monotonic())):
                    await self._wake.wait()

    async def _fill(self) -> None:
        """Go through the days that are kept, newest first.

        The recordings without a detection come after all the others. There are hours of work
        in a week of them, so they make way when it is time to look for new ones.
        """
        self._taken.clear()
        today = dt_util.now().date()
        for every in (False, True) if self.every else (False,):
            for back in range(self.days + 1):
                for camera in _camera_names(self.hass):
                    if every and time.monotonic() >= self._due:
                        return
                    await self._fill_day(camera, today - dt.timedelta(days=back), every)
                    if not self._supported:
                        return

    async def _fill_day(self, camera: str, date: dt.date, every: bool = False) -> None:
        entry_id, channel = camera.rsplit(":", 1)
        unlabelled = self.options.include_unlabelled
        day = (entry_id, int(channel), self.options.browse_stream, date)
        if not self.cache.is_day_fresh(*day, unlabelled):
            await self._quiet()
            task = self.cache.async_ensure_day(
                *day, self.options.split_minutes, include_unlabelled=unlabelled
            )
            if task is not None:
                await asyncio.wait([task])
        record = self.cache.peek_day(*day, unlabelled)
        if record is None or self._complete.get((camera, date, every)) == record.fetched_at:
            return
        files = record.files
        if every:
            if not record.unlabelled:
                return
            await self._quiet()
            files = await self.cache.async_every_file(*day, self.options.split_minutes)
            if files is None:
                return
        settled = time.time() - SETTLE_SECONDS
        rows = [
            (window, file)
            for file in files
            if (window := recording_window(camera, file)) and self._possible(window)
        ]
        recent = any(window["end"] >= settled for window, _ in rows)
        rows = [row for row in rows if row[0]["end"] < settled]
        rows.sort(key=lambda row: row[0]["start"], reverse=True)
        for first in range(0, len(rows), BATCH):
            batch = rows[first : first + BATCH]
            found = await self.pictures([window for window, _ in batch], images=False)
            if found is None:
                return
            for row, picture in zip(batch, found, strict=True):
                if picture is None:
                    if every and time.monotonic() >= self._due:
                        return
                    await self._serve_wanted()
                    if row[0]["id"] not in self._taken:
                        await self._take(*row)
        if not recent and not any(self._possible(w) and w["id"] in self._failed for w, _ in rows):
            self._complete[camera, date, every] = record.fetched_at

    async def _serve_wanted(self) -> None:
        """Take the pictures a panel is waiting for, the last it asked for first."""
        while self._wanted:
            window, file = self._wanted.popitem()[1]
            if (await self.pictures([window], images=False) or [True])[0] is None:
                await self._take(window, file)

    async def _quiet(self) -> None:
        """Wait until nobody has been watching for a while."""
        while True:
            left = QUIET_SECONDS - async_seconds_unwatched(self.hass)
            if async_get_manager(self.hass).busy:
                left = 2
            if left <= 0:
                return
            await asyncio.sleep(left)

    async def _take(self, window: dict[str, Any], file: dict[str, Any]) -> None:
        """Take a few stills from one recording and hand them to the search service."""
        stills = []
        length = window["end"] + 1 - window["start"]
        uneventful = self._uneventful(window["camera"], file)
        for second in [int(length / 2)] if uneventful else still_seconds(file, length):
            await self._quiet()
            still = await self._still(window["camera"], file, second)
            if still is None:
                break
            encoded = await self.hass.async_add_executor_job(b64encode, still)
            stills.append({"at": window["start"] + second, "image": encoded.decode("ascii")})
        if not stills:
            self._failed[window["id"]] = self._failed.get(window["id"], 0) + 1
            return
        self._failed.pop(window["id"], None)
        request = {"camera": window["camera"], "stills": stills, "keep_days": self.days}
        if uneventful and self._scenes:
            request["scene"] = True
        elif self._zooms:
            request["kinds"] = sorted({*(file.get("triggers") or ()), *(file.get("kinds") or ())})
        await self.search.post("thumb", request)
        self._taken.add(window["id"])

    @callback
    def _uneventful(self, camera: str, file: dict[str, Any]) -> bool:
        """Whether this only exists because the camera never stops recording.

        One look at such a recording is enough, where a camera that records events without
        saying what they were is worth several.
        """
        if file.get("triggers") or file.get("kinds"):
            return False
        entry_id, channel = camera.rsplit(":", 1)
        date = dt.date.fromisoformat(file["start_id"][:8])
        day = (entry_id, int(channel), self.options.browse_stream, date)
        # Whichever a panel or the background has asked for.
        records = (self.cache.peek_day(*day, inclusive) for inclusive in (False, True))
        return any(
            record is not None and is_continuous_day(record.files, date, record.unlabelled)
            for record in records
        )

    async def _still(self, camera: str, file: dict[str, Any], second: int) -> bytes | None:
        """Return one JPEG from a recording, or None when the recorder has none to give."""
        entry_id, channel = camera.rsplit(":", 1)
        binary = async_ffmpeg_binary(self.hass)
        playback_id = file.get("playback_id")
        if binary is None or not playback_id:
            return None
        try:
            source, number = _async_playback_target(
                self.hass,
                entry_id,
                int(channel),
                file.get("source_entry_id"),
                file.get("source_channel"),
            )
            # A whole-file recorder would send the entire recording for one picture.
            route = async_remembered_route(self.hass, source)
            if route == ROUTE_DOWNLOAD or async_get_host(self.hass, source).api.is_hub:
                return None
            recording = Recording(
                entry_id=source,
                channel=number,
                stream=self.options.browse_stream,
                filename=file["name"],
                start_id=file.get("file_start_id") or file["start_id"],
                playback_id=playback_id,
                seek=int(file.get("offset") or 0) + second,
            )
            async with asyncio.timeout(STILL_SECONDS):
                # A known route is not second-guessed: a refusal here is about this recording,
                # and must not change how the recorder's playback is opened.
                opened = await async_open_playback_stream(
                    self.hass, recording, routes=(route,) if route else ROUTE_ORDER_REALTIME
                )
                try:
                    clip = bytearray()
                    end = None
                    async for chunk in opened.response.content.iter_any():
                        clip += chunk
                        end = keyframe_end(clip)
                        if end is not None or len(clip) > MAX_BYTES:
                            break
                finally:
                    opened.response.close()
            if end is None:
                return None
            return await _decode(binary, bytes(clip[:end]))
        except (TimeoutError, ClientError, HomeAssistantError, OSError):
            # Can carry a signed URL, so only that it happened.
            _LOGGER.debug("No still from a recording of %s", camera)
            return None


async def _decode(binary: str, clip: bytes) -> bytes | None:
    """Turn one FLV keyframe into a JPEG."""
    process = await asyncio.create_subprocess_exec(
        binary,
        *("-loglevel", "error", "-f", "flv", "-i", "pipe:0", "-an", "-frames:v", "1"),
        # Large enough to crop a close-up from. The service makes it small.
        *(
            "-vf",
            "scale='min(640,iw)':-2",
            "-q:v",
            "4",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "pipe:1",
        ),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(STILL_SECONDS):
            image, _ = await process.communicate(clip)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    return image if image.startswith(b"\xff\xd8") else None
