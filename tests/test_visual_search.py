"""Exercise the search bridge using Home Assistant's actual websocket dispatch."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from homeassistant.config_entries import ConfigEntryState
from homeassistant.setup import async_setup_component
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.reolink_stamina.cache import DayRecord, day_key
from custom_components.reolink_stamina.const import DOMAIN
from custom_components.reolink_stamina.visual_search import valid_endpoint

from .conftest import FakeApi, FakeHost

TOKEN = "a" * 48
OPTIONS = {
    "visual_search": True,
    "search_url": "http://192.168.1.2:8099",
    "search_token": TOKEN,
    "require_admin": False,
}
COMMAND = {"type": f"{DOMAIN}/visual_search", "events": [], "query": "white van"}


@pytest.fixture
async def setup_search(hass):
    assert await async_setup_component(hass, "http", {})
    api = FakeApi(channels=[0])
    recorder = MockConfigEntry(domain="reolink")
    recorder.add_to_hass(hass)
    recorder.runtime_data = SimpleNamespace(host=FakeHost(api))
    recorder.mock_state(hass, ConfigEntryState.LOADED)
    entry = MockConfigEntry(domain=DOMAIN, options=OPTIONS)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return SimpleNamespace(
        data=hass.data[DOMAIN], api=api, camera=f"{recorder.entry_id}:0", entry=entry
    )


async def test_admin_search_scoped_to_recordings(hass, hass_ws_client, setup_search):
    fixture = setup_search
    data = fixture.data
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": f"{DOMAIN}/devices"})
    result = await client.receive_json()
    assert result["result"]["options"]["visual_search"]
    assert TOKEN not in str(result)
    assert OPTIONS["search_url"] not in str(result)
    moment = datetime(2026, 1, 5, 13, tzinfo=UTC)
    start_id = "20260105130000"
    key = day_key(fixture.camera.split(":")[0], 0, "sub", moment.date(), True)
    data.cache._days[key] = DayRecord(
        files=[
            {
                "start_id": start_id,
                "start": moment.isoformat(),
                "end": moment.replace(minute=5).isoformat(),
            }
        ]
    )
    row = f"{fixture.camera}:{start_id}"
    match = {"id": row, "at": int(moment.timestamp()) + 25}
    data.search.post = AsyncMock(
        return_value={"matches": [match], "provider": "clip", "indexed": 1}
    )
    await client.send_json_auto_id({**COMMAND, "events": [row, row, "other:0:" + start_id, "bad"]})
    result = await client.receive_json()
    assert result["result"]["matches"] == [match]
    data.search.post.assert_awaited_once_with(
        "search",
        {
            "query": "white van",
            "verify": False,
            "windows": [
                {
                    "id": row,
                    "camera": fixture.camera,
                    "start": int(moment.timestamp()),
                    "end": int(moment.timestamp()) + 299,
                }
            ],
        },
    )
    data.search.post.side_effect = TimeoutError
    await client.send_json_auto_id({**COMMAND, "events": [row], "verify": True})
    assert (await client.receive_json())["error"]["code"] == "search_unavailable"
    assert data.search.post.call_args.args[1]["verify"] is True
    assert data.search.post.call_args.args[1]["allow_cloud"] is False


async def test_non_admin_cannot_request_external_checks(
    hass, hass_ws_client, hass_read_only_access_token, setup_search
):
    client = await hass_ws_client(hass, hass_read_only_access_token)
    await client.send_json_auto_id({"type": f"{DOMAIN}/devices"})
    result = await client.receive_json()
    assert not result["result"]["options"]["visual_search"]
    await client.send_json_auto_id({**COMMAND, "verify": True})
    assert (await client.receive_json())["error"]["code"] == "unauthorized"
    await client.send_json_auto_id({"type": f"{DOMAIN}/search_settings"})
    assert (await client.receive_json())["error"]["code"] == "unauthorized"


async def test_watcher_coalesces_overlapping_detections(hass, setup_search):
    data = setup_search.data
    setup_search.api.get_snapshot = AsyncMock(return_value=b"jpeg")
    finished = asyncio.Event()

    async def indexed(*args):
        finished.set()

    data.search.post = AsyncMock(side_effect=indexed)
    sensor = "binary_sensor.drive"
    with patch(
        "custom_components.reolink_stamina.relevance.watcher.async_detection_map",
        return_value={sensor: (setup_search.camera, "person")},
    ):
        data.relevance.watcher.async_start()
    for state in ("off", "on", "off", "on"):
        hass.states.async_set(sensor, state)
    await asyncio.wait_for(finished.wait(), timeout=2)
    await hass.async_block_till_done()
    setup_search.api.get_snapshot.assert_awaited_once_with(0, stream="sub")
    data.search.post.assert_awaited_once()
    route, payload = data.search.post.call_args.args
    assert route == "index"
    assert payload["camera"] == setup_search.camera
    assert payload["image"] == "anBlZw=="


async def test_new_address_needs_new_token(hass, setup_search):
    flow = hass.config_entries.options
    result = await flow.async_init(setup_search.entry.entry_id)
    assert TOKEN not in str(result["data_schema"])
    result = await flow.async_configure(
        result["flow_id"],
        {
            "visual_search": True,
            "search_external": True,
            "hide_timer": True,
            "require_admin": True,
            "verify_tls": False,
        },
    )
    assert result["step_id"] == "external"
    result = await flow.async_configure(
        result["flow_id"], {"search_url": "https://different.example.org"}
    )
    assert result["errors"]["base"] == "invalid_search"


async def test_endpoint_validation():
    assert valid_endpoint(OPTIONS["search_url"], TOKEN)
    assert valid_endpoint("https://search.local", TOKEN)
    assert not valid_endpoint("http://example.org", TOKEN)
    assert not valid_endpoint("https://example.org", "short")
    assert not valid_endpoint("https://user:pass@example.org", TOKEN)
    assert not valid_endpoint("https://example.org/redirect", TOKEN)


async def test_search_settings_admin_and_local(hass, hass_ws_client, setup_search):
    setup_search.data.search.post = AsyncMock(return_value={"cloud_configured": True})
    client = await hass_ws_client(hass)
    cmd = {"type": f"{DOMAIN}/search_settings"}
    await client.send_json_auto_id(cmd)
    reply = await client.receive_json()
    assert TOKEN not in str(reply)
    assert reply["result"]["search_external"]
    assert reply["result"]["cloud_configured"]
    settings = {"visual_search": True, "search_external": False, "search_cloudflare": False}
    with patch("custom_components.reolink_stamina.search_settings._pair", return_value="b" * 64):
        await client.send_json_auto_id({**cmd, "settings": settings})
        reply = await client.receive_json()
    assert reply["result"] == settings
    await hass.async_block_till_done()
    saved = setup_search.entry.options
    assert saved["search_url"] == "http://local-stamina-search:8099"
    assert saved["search_token"] == "b" * 64
    assert saved["require_admin"] is False


async def test_local_config_no_address(hass, setup_search):
    flow = hass.config_entries.options
    step = await flow.async_init(setup_search.entry.entry_id)
    assert "search_url" not in step["data_schema"].schema
    assert "search_token" not in step["data_schema"].schema
    fields = dict(
        visual_search=True,
        search_external=False,
        hide_timer=True,
        require_admin=True,
        verify_tls=False,
    )
    result = await flow.async_configure(step["flow_id"], fields)
    assert result["errors"]["base"] == "missing_search_app"
    with patch("custom_components.reolink_stamina.search_settings._pair", return_value=TOKEN):
        result = await flow.async_configure(step["flow_id"], fields)
    assert result["step_id"] == "player"


async def test_pair_starts_installed_app_once():
    from homeassistant.components.hassio import AddonState

    from custom_components.reolink_stamina.search_settings import search_options

    hass = SimpleNamespace(config=SimpleNamespace(components={"hassio"}))
    app = AsyncMock()
    info = SimpleNamespace(state=AddonState.NOT_RUNNING, options={"retention_days": 3})
    app.async_get_addon_info.return_value = info
    with patch("homeassistant.components.hassio.AddonManager", return_value=app):
        fields = {"visual_search": True}
        saved = await search_options(hass, {}, fields)
        token = saved["search_token"]
        assert len(token) == 64
        app.async_set_addon_options.assert_awaited_once_with(
            {"retention_days": 3, "search_token": token}
        )
        info.state = AddonState.RUNNING
        info.options["search_token"] = token
        assert await search_options(hass, saved, fields) == saved
    app.async_start_addon.assert_awaited_once()
    app.async_restart_addon.assert_not_called()
