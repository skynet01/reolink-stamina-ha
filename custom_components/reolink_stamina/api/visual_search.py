"""Search only the event windows currently available to the panel."""

from __future__ import annotations

import asyncio
from typing import Any

from aiohttp import ClientError
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util
import voluptuous as vol

from ..const import DOMAIN
from ..relevance.journal import camera_key
from ..reolink_registry import async_discover_devices
from ..search_settings import CONF_CLOUD, CONF_EXTERNAL, search_defaults, search_options
from ..time_of_day import filter_windows, parse_time_of_day
from ..visual_search import (
    CONF_SEARCH,
    CONF_TOKEN,
    CONF_URL,
    async_detection_spans,
    recording_windows,
)
from .shared import _access


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/visual_search",
        vol.Required("query"): vol.All(str, vol.Strip, vol.Length(min=1, max=240)),
        vol.Required("events"): vol.All([vol.All(str, vol.Length(max=256))], vol.Length(max=2000)),
        vol.Optional("verify", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_visual_search(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Restrict access to snapshots and external checks to administrators."""
    data = _access(hass, connection, msg)
    if data is None:
        return
    if not connection.user.is_admin or data.search is None:
        connection.send_error(
            msg["id"], websocket_api.const.ERR_UNAUTHORIZED, "Visual search unavailable"
        )
        return
    cameras = {
        camera_key(device.entry_id, camera.channel)
        for device in async_discover_devices(hass, include_all_devices=True)
        for camera in device.cameras
    }
    windows = recording_windows(data.cache, data.options.browse_stream, msg["events"], cameras)
    # "cat in the morning" searches for "cat" in frames taken in the local morning.
    query, ranges = parse_time_of_day(msg["query"])
    zone = await dt_util.async_get_time_zone(hass.config.time_zone)
    zone = zone or dt_util.get_default_time_zone()
    windows = filter_windows(windows, ranges, zone)
    if not windows:
        connection.send_result(
            msg["id"], {"matches": [], "indexed": 0, "provider": "clip", "eligible": 0}
        )
        return
    if data.relevance is not None:
        await async_detection_spans(data.relevance.journal, windows)
    try:
        payload = {"windows": windows, "query": query or msg["query"], "verify": msg["verify"]}
        if msg["verify"] and not data.search.entry.options.get(CONF_CLOUD, False):
            payload["allow_cloud"] = False
        result = await data.search.post("search", payload, legacy=("detections",))
        if not isinstance(result, dict) or not isinstance(result.get("matches"), list):
            raise ValueError
    except (TimeoutError, ClientError, ValueError):
        connection.send_error(
            msg["id"], "search_unavailable", "Check the visual search service and token."
        )
        return
    connection.send_result(msg["id"], {**result, "eligible": len(windows)})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/search_settings",
        vol.Optional("settings"): {
            vol.Required(CONF_SEARCH): bool,
            vol.Required(CONF_EXTERNAL): bool,
            vol.Required(CONF_CLOUD): bool,
            vol.Optional(CONF_URL): vol.All(str, vol.Length(max=1024)),
            vol.Optional(CONF_TOKEN): vol.All(str, vol.Length(max=256)),
        },
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_search_settings(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Configure only the search fields, without returning saved tokens to the panel."""
    data = _access(hass, connection, msg)
    if data is None:
        return
    (entry,) = hass.config_entries.async_entries(DOMAIN)
    if "settings" in msg:
        try:
            values = await search_options(hass, entry.options, msg["settings"])
        except ValueError as err:
            connection.send_error(msg["id"], str(err), "Check your search settings")
            return
        options = dict(entry.options)
        options.pop(CONF_TOKEN, None)
        options.pop(CONF_URL, None)
        options.update(values)
        hass.config_entries.async_update_entry(entry, options=options)
    result = search_defaults(entry.options)
    if "settings" not in msg and data.search is not None:
        try:
            async with asyncio.timeout(2):
                status = await data.search.post("status", {})
            result["cloud_configured"] = status.get("cloud_configured") is True
            limit = status.get("daily_limit")
            if isinstance(limit, int) and not isinstance(limit, bool) and 0 <= limit <= 100:
                result["cloud_daily_limit"] = limit
        except (TimeoutError, ClientError, ValueError, AttributeError):
            pass
    if result[CONF_EXTERNAL]:
        result[CONF_URL] = entry.options.get(CONF_URL, "")
    connection.send_result(msg["id"], result)
