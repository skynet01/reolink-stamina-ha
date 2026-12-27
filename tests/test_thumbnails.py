"""Pictures for recordings AI search has none of: which second, when, and in what order."""

from __future__ import annotations

from dataclasses import replace
from datetime import timedelta
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from homeassistant.config_entries import ConfigEntryState
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.reolink_stamina import playback_route, thumbnails
from custom_components.reolink_stamina.cache import DayRecord, day_key
from custom_components.reolink_stamina.const import DOMAIN, FILE_SCHEMA_VERSION
from custom_components.reolink_stamina.playback_route import (
    async_note_playback,
    async_seconds_unwatched,
    async_watching,
)
from custom_components.reolink_stamina.thumbnails import keyframe_end, still_seconds
from custom_components.reolink_stamina.visual_search import UnknownRouteError

from .conftest import FakeApi, FakeHost
from .test_visual_search import OPTIONS


def _tag(kind: int, body: bytes) -> bytes:
    return bytes([kind]) + len(body).to_bytes(3, "big") + bytes(7) + body + bytes(4)


HEADER = b"FLV\x01\x05" + bytes(8)
CONFIG = _tag(9, b"\x17\x00" + bytes(20))
SOUND = _tag(8, b"\xaf\x01" + bytes(9))
KEYFRAME = _tag(9, b"\x17\x01" + bytes(400))
BETWEEN = _tag(9, b"\x27\x01" + bytes(50))


def test_a_stream_is_read_to_the_end_of_its_first_keyframe():
    lead = HEADER + CONFIG + SOUND
    whole = lead + KEYFRAME
    assert keyframe_end(whole + BETWEEN) == len(whole)
    # Every cut short of it is "not yet", including inside a header.
    assert {keyframe_end(whole[:size]) for size in range(len(whole))} == {None}
    assert keyframe_end(lead + BETWEEN) is None
    # H.265 the way Reolink numbers it, and the way the format was later extended.
    for first in (b"\x1c\x01", b"\x91h", b"\x93h"):
        assert keyframe_end(HEADER + _tag(9, first + bytes(30))) == len(HEADER) + 47
    assert keyframe_end(HEADER + _tag(9, b"\x90h" + bytes(30))) is None


def test_which_seconds_are_looked_at():
    # A detection says when. The first one counts, whatever it was of.
    assert still_seconds(
        {"moments": {"person": [40, 90], "vehicle": [12], "motion": [1]}}, 300
    ) == [14]
    assert still_seconds({"moments": {"person": [299]}}, 300) == [298]
    # Motion says when, several times over.
    assert still_seconds({"moments": {"motion": [58]}}, 300) == [60]
    assert len(still_seconds({"moments": {"motion": list(range(0, 290, 10))}}, 300)) == 6
    # Nothing does: spread over the recording.
    assert still_seconds({}, 300) == [25, 75, 125, 175, 225, 275]
    assert still_seconds({"moments": {}}, 3) == [0, 1]
    assert still_seconds({}, 1) == [0]


async def test_somebody_watching(hass):
    assert async_seconds_unwatched(hass) == float("inf")
    with async_watching(hass), async_watching(hass):
        assert async_seconds_unwatched(hass) == 0
    clock = time.monotonic()
    with patch.object(playback_route, "time") as fake:
        fake.monotonic.return_value = clock + 30
        assert async_seconds_unwatched(hass) == pytest.approx(30, abs=1)
        async_note_playback(hass)
        assert async_seconds_unwatched(hass) == 0


@pytest.fixture
async def filled(hass):
    """Set up a camera with four recordings from the last hour, and a service with one picture."""
    assert await async_setup_component(hass, "http", {})
    recorder = MockConfigEntry(domain="reolink")
    recorder.add_to_hass(hass)
    recorder.runtime_data = SimpleNamespace(host=FakeHost(FakeApi(channels=[0])))
    recorder.mock_state(hass, ConfigEntryState.LOADED)
    entry = MockConfigEntry(domain=DOMAIN, options={**OPTIONS, "thumbnails": True, "thumb_days": 1})
    entry.add_to_hass(hass)
    with patch.object(thumbnails.Thumbnails, "start"):
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()
    data = hass.data[DOMAIN]
    camera = f"{recorder.entry_id}:0"
    begin = dt_util.now().replace(microsecond=0) - timedelta(minutes=30)
    files = []
    for number in range(4):
        start = begin + timedelta(minutes=5 * number)
        files.append(
            {
                "start_id": f"{start:%Y%m%d%H%M%S}",
                "file_start_id": "20260101000000",
                "playback_id": "20260101070000",
                "name": f"clip{number}",
                "offset": 100.0,
                "start": start.isoformat(),
                "end": (start + timedelta(minutes=5)).isoformat(),
                "moments": {"person": [10]} if number else {},
                "triggers": ["motion", "person"] if number else [],
            }
        )
    today = dt_util.now().date()
    for back in (0, 1):
        date = today - timedelta(days=back)
        data.cache._days[day_key(recorder.entry_id, 0, "sub", date)] = DayRecord(
            files=files if date == begin.date() else [],
            fetched_at=time.time(),
            schema=FILE_SCHEMA_VERSION,
        )
    rows = [f"{camera}:{file['start_id']}" for file in files]
    have = {files[1]["name"]}
    starts = {int(dt_util.parse_datetime(f["start"]).timestamp()): f["name"] for f in files}
    stored = []

    async def service(route, payload):
        assert payload["keep_days"] == 1
        if route == "thumbs":
            return {
                "thumbs": [
                    {"at": w["start"] + 1, "jpeg": "/9j/2Q=="}
                    if starts[w["start"]] in have
                    else None
                    for w in payload["windows"]
                ]
            }
        assert route == "thumb"
        name = next(n for s, n in starts.items() if s <= payload["stills"][0]["at"] < s + 300)
        have.add(name)
        stored.append((name, [still["at"] for still in payload["stills"]]))
        return {"at": 0}

    data.search.post = AsyncMock(side_effect=service)
    opened = []

    async def chunks():
        yield HEADER + CONFIG
        yield KEYFRAME + BETWEEN

    async def stream(_hass, recording, *, routes):
        opened.append(recording)
        content = SimpleNamespace(iter_any=chunks)
        return SimpleNamespace(response=SimpleNamespace(content=content, close=MagicMock()))

    with (
        patch.object(thumbnails, "async_open_playback_stream", side_effect=stream) as opener,
        patch.object(thumbnails, "_decode", return_value=b"\xff\xd8x") as decode,
        patch.object(thumbnails, "async_ffmpeg_binary", return_value="ffmpeg"),
    ):
        yield SimpleNamespace(
            data=data,
            thumbs=data.thumbnails,
            rows=rows,
            files=files,
            stored=stored,
            opened=opened,
            opener=opener,
            decode=decode,
            begin=int(begin.timestamp()),
        )


async def test_fills_in_what_is_missing_newest_first(filled):
    await filled.thumbs._fill()
    assert [name for name, _ in filled.stored] == ["clip3", "clip2", "clip0"]
    assert filled.stored[0][1] == [filled.begin + 900 + 12]
    # Without a detection the service gets several to choose from.
    assert len(filled.stored[2][1]) == 6
    first = filled.opened[0]
    assert (first.filename, first.seek, first.stream) == ("clip3", 112, "sub")
    assert filled.decode.call_args.args[1] == HEADER + CONFIG + KEYFRAME
    # Nothing left to do costs neither the recorder nor the service anything.
    filled.data.search.post.reset_mock()
    await filled.thumbs._fill()
    filled.data.search.post.assert_not_awaited()


async def test_a_service_that_zooms_in(hass, hass_ws_client, filled):
    """It is told what was detected, and the player asks it for the whole scene."""
    asked = []

    async def service(route, payload):
        asked.append((route, payload))
        if route == "examples":
            return {"groups": []}
        if route == "thumb":
            return {"at": 0}
        jpeg = "/9j/AAAA" if payload.get("whole") else "/9j/2Q=="
        window = payload["windows"][0]
        first = {"at": window["start"], "jpeg": jpeg, "zoomed": not payload.get("whole")}
        return {"thumbs": [first, *[None] * (len(payload["windows"]) - 1)], "zoom": True}

    # Everything has a picture from before the service was updated.
    await filled.thumbs._fill()
    filled.data.search.post = AsyncMock(side_effect=service)
    await filled.thumbs.pictures([{"camera": "a:0", "start": 0, "end": 1}])
    await filled.thumbs._fill()
    kinds = [payload["kinds"] for route, payload in asked if route == "thumb"]
    assert kinds == [["motion", "person"], ["motion", "person"], []]

    client = await hass_ws_client(hass)
    command = {"type": f"{DOMAIN}/thumbnails", "events": filled.rows[:2]}
    await client.send_json_auto_id(command)
    reply = (await client.receive_json())["result"]
    assert reply["zoomed"] == list(reply["images"]) == filled.rows[:1]
    await client.send_json_auto_id({**command, "events": filled.rows[:1], "large": True})
    reply = (await client.receive_json())["result"]
    assert reply == {"images": {filled.rows[0]: "data:image/jpeg;base64,/9j/AAAA"}}


async def test_an_older_service_is_sent_nothing_it_would_refuse(hass, hass_ws_client, filled):
    """It rejects a request with a field it does not know."""
    await filled.thumbs._fill()
    client = await hass_ws_client(hass)
    command = {"type": f"{DOMAIN}/thumbnails", "events": filled.rows[:1], "large": True}
    post = filled.data.search.post
    service = post.side_effect

    async def with_examples(route, payload):
        return {"groups": []} if route == "examples" else await service(route, payload)

    post.side_effect = with_examples
    await client.send_json_auto_id(command)
    assert list((await client.receive_json())["result"]["images"]) == filled.rows[:1]
    assert not any({"kinds", "whole"} & call.args[1].keys() for call in post.await_args_list)


async def test_what_a_panel_shows_goes_first(hass, hass_ws_client, filled):
    client = await hass_ws_client(hass)
    command = {"type": f"{DOMAIN}/thumbnails", "events": filled.rows}
    await client.send_json_auto_id(command.copy())
    reply = (await client.receive_json())["result"]
    assert list(reply["images"]) == [filled.rows[1]]
    assert reply["coming"] == [filled.rows[0], *filled.rows[2:]]
    filled.thumbs._wanted.pop(filled.rows[3])
    await filled.thumbs._fill()
    assert [name for name, _ in filled.stored] == ["clip2", "clip0", "clip3"]
    await client.send_json_auto_id(command.copy())
    reply = (await client.receive_json())["result"]
    assert (len(reply["images"]), reply["coming"]) == (4, [])


async def test_nothing_is_asked_of_the_recorder_while_somebody_watches(hass, filled):
    waited = []

    async def sleep(seconds):
        waited.append(seconds)
        assert not filled.opened
        if len(waited) == 1:
            watching.__exit__(None, None, None)
        else:
            hass.data[playback_route._WATCH_KEY].last -= seconds

    watching = async_watching(hass)
    watching.__enter__()
    with patch.object(thumbnails.asyncio, "sleep", side_effect=sleep):
        await filled.thumbs._fill()
    assert waited[0] == thumbnails.QUIET_SECONDS
    assert len(filled.stored) == 3


async def test_a_recording_that_will_not_play_is_given_up_on(filled):
    filled.opener.side_effect = playback_route.PlaybackRouteError("no")
    for _ in range(3):
        await filled.thumbs._fill()
    assert filled.opener.call_count == 3 * thumbnails.ATTEMPTS
    assert not filled.stored
    # Then the panel is told there is none, rather than that one is on its way.
    window = {"id": filled.rows[0], "start": filled.begin, "end": filled.begin + 299}
    assert filled.thumbs.want([(window, {})]) == []


async def test_a_recorder_that_only_sends_whole_files_is_left_alone(hass, filled):
    entry_id = filled.rows[0].split(":")[0]
    playback_route.async_remember_route(hass, entry_id, playback_route.ROUTE_DOWNLOAD)
    await filled.thumbs._fill()
    filled.opener.assert_not_called()
    playback_route.async_remember_route(hass, entry_id, playback_route.ROUTE_PLAYBACK)
    filled.thumbs._failed.clear()
    await filled.thumbs._fill()
    # One recording's refusal must not teach the recorder's playback a different route.
    assert filled.opener.call_args.kwargs["routes"] == (playback_route.ROUTE_PLAYBACK,)


async def test_an_older_service_and_a_short_reach(filled):
    window = {"id": filled.rows[0], "start": filled.begin, "end": filled.begin + 299}
    old = {**window, "start": filled.begin - 2 * 86400}
    assert filled.thumbs.want([(old, {})]) == []
    recent = {**window, "end": int(time.time())}
    # On its way, but the recorder would not play it yet.
    assert filled.thumbs.want([(recent, {})]) == [filled.rows[0]]
    assert not filled.thumbs._wanted
    filled.data.search.post = AsyncMock(side_effect=UnknownRouteError)
    await filled.thumbs._fill()
    filled.data.search.post.assert_awaited_once()
    assert filled.thumbs.want([(window, {})]) == []
    filled.opener.assert_not_called()


async def test_the_settings(hass, hass_ws_client, filled):
    client = await hass_ws_client(hass)
    settings = {"visual_search": True, "search_external": True, "search_cloudflare": False}
    settings["search_url"] = OPTIONS["search_url"]
    command = {"type": f"{DOMAIN}/search_settings"}

    async def save(**fields):
        await client.send_json_auto_id({**command, "settings": {**settings, **fields}})
        reply = await client.receive_json()
        await hass.async_block_till_done()
        return reply.get("error", {}).get("code"), hass.data[DOMAIN].thumbnails

    async def offered():
        await client.send_json_auto_id({"type": f"{DOMAIN}/devices"})
        return (await client.receive_json())["result"]["options"]["thumbnails"]

    for days in (0, 31):
        assert (await save(thumb_days=days))[0] == "invalid_format"
    code, fresh = await save(thumb_days=3, thumb_all=True)
    assert (code, fresh.days, fresh.every, await offered()) == (None, 3, True, True)
    # Off: the panel has no button, nothing is made, and what was made is not kept.
    code, fresh = await save(thumbnails=False)
    assert (code, fresh.days, await offered()) == (None, 0, False)
    window = {"id": filled.rows[0], "start": filled.begin, "end": filled.begin + 299}
    assert fresh.want([(window, {})]) == []
    # The choices are still there when it is switched on again.
    code, fresh = await save(thumbnails=True)
    assert (code, fresh.days, fresh.every) == (None, 3, True)


@pytest.fixture
def around_the_clock(filled):
    """Make the camera record without a pause, so that clip0 is filler and was left out."""
    cache = filled.data.cache
    plain = filled.files.pop(0)
    for key, day in cache._days.items():
        if day.files:
            cache._days[key] = replace(day, unlabelled=1)
    searches = []

    async def search(_hass, _entry, _channel, _stream, date, _split, inclusive, **_):
        searches.append((date, inclusive))
        begun = dt_util.parse_datetime(plain["start"]).date()
        return ([plain, *filled.files] if date == begun else []), 0

    with patch("custom_components.reolink_stamina.cache.async_search_day", side_effect=search):
        yield SimpleNamespace(plain=plain, searches=searches)


async def test_footage_nothing_was_detected_in_waits_for_the_setting(filled, around_the_clock):
    filled.thumbs._due = time.monotonic() + 900
    await filled.thumbs._fill()
    assert [name for name, _ in filled.stored] == ["clip3", "clip2"]
    assert not around_the_clock.searches

    filled.thumbs.every = True
    kept = len(filled.data.cache._days)
    await filled.thumbs._fill()
    # One look is enough where nothing happened.
    assert filled.stored[2:] == [("clip0", [filled.begin + 150])]
    # Looked up, not kept: there are hundreds a day, and nobody asked to see them.
    assert [inclusive for _, inclusive in around_the_clock.searches] == [True]
    assert len(filled.data.cache._days) == kept
    await filled.thumbs._fill()
    assert len(filled.stored) == 3
    assert len(around_the_clock.searches) == 1


async def test_footage_nothing_was_detected_in_makes_way_for_new_detections(
    filled, around_the_clock
):
    filled.thumbs.every = True
    filled.thumbs._due = time.monotonic()
    await filled.thumbs._fill()
    assert [name for name, _ in filled.stored] == ["clip3", "clip2"]
    assert not around_the_clock.searches


async def test_nothing_is_looked_for_where_nothing_was_detected(filled, around_the_clock):
    """A service that knows how keeps the whole scene. An older one is not asked to."""
    post = filled.data.search.post
    service = post.side_effect

    async def newer(route, payload):
        return {**await service(route, payload), "zoom": True, "scenes": True}

    post.side_effect = newer
    filled.thumbs.every = True
    filled.thumbs._due = time.monotonic() + 900
    await filled.thumbs._fill()
    sent = [call.args[1] for call in post.await_args_list if call.args[0] == "thumb"]
    assert [("scene" in body, body.get("kinds")) for body in sent] == [
        (False, ["motion", "person"]),
        (False, ["motion", "person"]),
        (True, None),
    ]
