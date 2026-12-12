"""Serves the frontend bundle and registers the sidebar panel."""

from __future__ import annotations

import hashlib
from pathlib import Path

from aiohttp import web

from homeassistant.components import frontend, panel_custom
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant

from .const import (
    PANEL_ELEMENT,
    PANEL_ICON,
    PANEL_JS_URL,
    PANEL_TITLE,
    PANEL_URL_PATH,
)

_VIEW_REGISTERED = "state_machine_panel_view"
PANEL_JS = Path(__file__).parent / "www" / "panel.js"


class PanelJsView(HomeAssistantView):
    """Serves panel.js with no-cache, so a rebuilt bundle shows up on reload.

    Module scripts are fetched without the auth header, like HA's own frontend files.
    """

    url = PANEL_JS_URL
    name = "state_machine:panel_js"
    requires_auth = False

    async def get(self, request: web.Request) -> web.StreamResponse:
        if not PANEL_JS.is_file():
            return web.Response(status=404, text="panel.js not built: run `make build`")
        return web.FileResponse(PANEL_JS, headers={"Cache-Control": "no-cache"})


def _bundle_hash(hass: HomeAssistant) -> str:
    try:
        return hashlib.sha1(PANEL_JS.read_bytes()).hexdigest()[:10]
    except FileNotFoundError:
        return "missing"


async def async_register_panel(hass: HomeAssistant) -> None:
    # Views can't be removed, so a reloaded entry must not add a second one.
    if not hass.data.get(_VIEW_REGISTERED):
        hass.http.register_view(PanelJsView())
        hass.data[_VIEW_REGISTERED] = True
    version = await hass.async_add_executor_job(_bundle_hash, hass)
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name=PANEL_ELEMENT,
        module_url=f"{PANEL_JS_URL}?v={version}",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        require_admin=True,
        config={},
    )


def async_unregister_panel(hass: HomeAssistant) -> None:
    frontend.async_remove_panel(hass, PANEL_URL_PATH)
