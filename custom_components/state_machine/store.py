"""Persists machine definitions in HA's .storage and announces changes."""

from __future__ import annotations

from copy import deepcopy
from typing import Any
import uuid

from homeassistant.core import HomeAssistant
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.storage import Store

from .const import (
    CHANGE_CREATED,
    CHANGE_DELETED,
    CHANGE_UPDATED,
    DOMAIN,
    SIGNAL_MACHINE_CHANGED,
    STORAGE_KEY,
    STORAGE_VERSION,
    issue_ids,
)
from .activity import ActivityLog
from .traces import TraceStore
from .validation import MachineInvalid, async_validate_machine, validate_structure


def new_id() -> str:
    return uuid.uuid4().hex[:12]


class MachineStore:
    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store: Store[dict[str, Any]] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self.machines: dict[str, dict[str, Any]] = {}
        self.activity = ActivityLog(hass)
        self.traces = TraceStore()

    async def async_load(self) -> None:
        await self.activity.async_load()
        data = await self._store.async_load() or {}
        self.machines = {}
        for m in data.get("machines", []):
            try:
                m = validate_structure(m)
            except MachineInvalid:
                pass  # keep it as it is; the entity reports why it can't run
            self.machines[m["id"]] = m

    def _save(self) -> None:
        self._store.async_delay_save(lambda: {"machines": list(self.machines.values())}, 1)

    async def async_create(self, name: str) -> dict[str, Any]:
        state_id = new_id()
        return await self.async_add(
            {
                "name": name,
                "initial_state": state_id,
                "states": [{"id": state_id, "name": "Idle", "actions": [], "x": 0, "y": 0}],
                "transitions": [],
            }
        )

    async def async_add(self, data: dict[str, Any]) -> dict[str, Any]:
        """Create a machine from a definition (a new one, an import or a copy), with a new id."""
        if not isinstance(data, dict):
            raise MachineInvalid("Not a state machine: expected a mapping with name, states and transitions")
        return await self._async_put({**data, "id": new_id()}, CHANGE_CREATED)

    async def async_update(self, machine_id: str, data: dict[str, Any]) -> dict[str, Any]:
        if machine_id not in self.machines:
            raise MachineInvalid("No such state machine")
        return await self._async_put({**data, "id": machine_id}, CHANGE_UPDATED)

    async def _async_put(self, data: dict[str, Any], change: str) -> dict[str, Any]:
        """Validate a machine fully, store it and announce it."""
        # Stored with the defaults filled in (empty lists etc.), so clients can rely on every field.
        machine = validate_structure(deepcopy(data))
        await async_validate_machine(self.hass, machine)
        self.machines[machine["id"]] = machine
        self._save()
        async_dispatcher_send(self.hass, SIGNAL_MACHINE_CHANGED, change, machine)
        return machine

    async def async_delete(self, machine_id: str) -> None:
        """Delete a machine and everything kept about it: its activity, traces and Repairs issue."""
        machine = self.machines.pop(machine_id, None)
        if machine is None:
            raise MachineInvalid("No such state machine")
        self._save()
        self.activity.clear(machine_id)
        self.traces.clear(machine_id)
        for issue_id in issue_ids(machine_id):
            ir.async_delete_issue(self.hass, DOMAIN, issue_id)
        async_dispatcher_send(self.hass, SIGNAL_MACHINE_CHANGED, CHANGE_DELETED, machine)
