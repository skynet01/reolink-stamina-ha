"""Pair a local Supervisor app or validate an administrator's external index."""

from __future__ import annotations

import logging
import secrets
from typing import Any

from aiohttp import ClientError, ClientTimeout
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .visual_search import CONF_SEARCH, CONF_TOKEN, CONF_URL, LOCAL_URL, valid_endpoint

CONF_EXTERNAL = "search_external"
CONF_CLOUD = "search_cloudflare"
# Optional learning signal: how unlike a camera's usual view a snapshot looks, from the index.
CONF_NOVELTY = "search_novelty"
# Small pictures in the recordings list, for whoever switches them on there.
CONF_THUMBS = "thumbnails"
# How many days of recordings get one.
CONF_THUMB_DAYS = "thumb_days"
DEFAULT_THUMB_DAYS = 7
MAX_THUMB_DAYS = 30
# Also for the recordings of a camera that never stops, in which nothing was detected.
CONF_THUMB_ALL = "thumb_all"
_LOGGER = logging.getLogger(__name__)


def search_defaults(options):
    """Keep existing external installs working without exposing any credential."""
    url = options.get(CONF_URL, "")
    return {
        CONF_SEARCH: bool(options.get(CONF_SEARCH)),
        CONF_EXTERNAL: options.get(CONF_EXTERNAL, bool(url and url != LOCAL_URL)),
        CONF_CLOUD: options.get(CONF_CLOUD, False),
        CONF_NOVELTY: options.get(CONF_NOVELTY, False),
        CONF_THUMBS: options.get(CONF_THUMBS, False),
        CONF_THUMB_DAYS: options.get(CONF_THUMB_DAYS, DEFAULT_THUMB_DAYS),
        CONF_THUMB_ALL: options.get(CONF_THUMB_ALL, False),
    }


async def _pair(hass: HomeAssistant) -> str:
    """Provision a random app token over the private Supervisor API."""
    if "hassio" not in hass.config.components:
        raise ValueError("missing_search_app")
    from homeassistant.components.hassio import AddonError, AddonManager, AddonState

    try:
        manager = AddonManager(hass, _LOGGER, "Stamina Search", "local_stamina_search")
        info = await manager.async_get_addon_info()
        if info.state not in (AddonState.RUNNING, AddonState.NOT_RUNNING):
            raise ValueError("missing_search_app")
        token = info.options.get("search_token", "")
        if not token:
            token = secrets.token_hex(32)
            await manager.async_set_addon_options({**info.options, "search_token": token})
            if info.state == AddonState.RUNNING:
                await manager.async_restart_addon()
        if info.state == AddonState.NOT_RUNNING:
            await manager.async_start_addon()
    except (AddonError, KeyError, TimeoutError) as err:
        raise ValueError("missing_search_app") from err
    return token


def _saved_or_typed_token(options, url: str, typed: str) -> str:
    """Return the typed token, or the saved one, which never goes to a changed host."""
    return typed or (options.get(CONF_TOKEN, "") if url == options.get(CONF_URL) else "")


async def check_service(hass: HomeAssistant, options, url: str, token: str) -> str:
    """Try an external search service without saving it. Returns "ok" or what is wrong."""
    url = url.strip().rstrip("/")
    token = _saved_or_typed_token(options, url, token.strip())
    if url == LOCAL_URL or not valid_endpoint(url, "x" * 32):
        return "bad_address"
    if not token:
        return "no_token"
    if not valid_endpoint(url, token):
        return "bad_token"
    try:
        async with async_get_clientsession(hass).post(
            f"{url}/status",
            json={},
            headers={"Authorization": f"Bearer {token}"},
            allow_redirects=False,
            timeout=ClientTimeout(total=10, connect=5),
        ) as response:
            if response.status == 401:
                return "wrong_token"
            if response.status != 200:
                return "not_search"
            body = await response.content.read(4096)
    except (TimeoutError, ClientError):
        return "unreachable"
    return "ok" if b'"cloud_configured"' in body else "not_search"


async def search_options(hass: HomeAssistant, options, fields) -> dict[str, Any]:
    """Save only search fields and never forward a credential to a changed host."""
    values = search_defaults(options)
    values.update({key: fields[key] for key in values if key in fields})
    if not values[CONF_SEARCH]:
        return {
            CONF_SEARCH: False,
            CONF_EXTERNAL: False,
            CONF_CLOUD: False,
            CONF_NOVELTY: False,
            # Nothing runs without search, so these are still there when it returns.
            CONF_THUMBS: values[CONF_THUMBS],
            CONF_THUMB_DAYS: values[CONF_THUMB_DAYS],
            CONF_THUMB_ALL: values[CONF_THUMB_ALL],
        }
    if values[CONF_EXTERNAL]:
        url = fields.get(CONF_URL, "").strip().rstrip("/")
        token = fields.get(CONF_TOKEN, "").strip()
        if url == LOCAL_URL:
            raise ValueError("invalid_search")
        token = _saved_or_typed_token(options, url, token)
    else:
        url = LOCAL_URL
        token = await _pair(hass)
    if not valid_endpoint(url, token):
        raise ValueError("invalid_search")
    return {**values, CONF_URL: url, CONF_TOKEN: token}
