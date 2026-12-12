"""Visual State Machine: automations drawn as states and transitions."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from .panel import async_register_panel, async_unregister_panel
from .store import MachineStore
from .websocket import async_register_commands

PLATFORMS = [Platform.SELECT]

type StateMachineConfigEntry = ConfigEntry[MachineStore]


async def async_setup_entry(hass: HomeAssistant, entry: StateMachineConfigEntry) -> bool:
    store = MachineStore(hass)
    await store.async_load()
    entry.runtime_data = store
    async_register_commands(hass)
    await async_register_panel(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: StateMachineConfigEntry) -> bool:
    async_unregister_panel(hass)
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
