"""One select entity per machine: its state is the machine's current state.

Choosing an option moves the machine there and runs that state's actions. The state is restored when HA
restarts (without running the actions again).

The entity also holds whether the machine is turned off (not running at all) or locked (staying in its
state, optionally until a set time), restored across restarts like the state, and offers the
state_machine.turn_on / turn_off / lock / unlock services for them.

A locked machine can still be moved by a user choosing an option, and stays locked in the new state. A
choice made by an automation or a state machine's actions (a service call without a user) is refused.
"""

from __future__ import annotations

from datetime import datetime, timedelta
import logging
from typing import Any

import voluptuous as vol

from homeassistant.components.select import SelectEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import entity_platform
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.event import async_track_point_in_utc_time
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.helpers.restore_state import RestoreEntity
from homeassistant.helpers.start import async_at_started
from homeassistant.util import dt as dt_util

from .const import (
    CHANGE_CREATED,
    CHANGE_DELETED,
    CHANGE_UPDATED,
    DOMAIN,
    SIGNAL_MACHINE_CHANGED,
    issue_ids,
)
from .activity import ActivityLog
from .runtime import MachineRunner, StateChange
from .store import MachineStore
from .traces import TraceStore
from .validation import MachineInvalid, async_validate_machine, behavior

_LOGGER = logging.getLogger(__package__)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    store: MachineStore = entry.runtime_data
    entities: dict[str, StateMachineEntity] = {}

    def add(machine: dict[str, Any]) -> None:
        entity = StateMachineEntity(machine, store.activity, store.traces)
        entities[machine["id"]] = entity
        async_add_entities([entity])

    for machine in store.machines.values():
        add(machine)

    async def on_change(change: str, machine: dict[str, Any]) -> None:
        if change == CHANGE_CREATED:
            add(machine)
        elif change == CHANGE_UPDATED and (entity := entities.get(machine["id"])):
            await entity.async_set_machine(machine)
        elif change == CHANGE_DELETED and (entity := entities.pop(machine["id"], None)):
            # The store has forgotten the rest (activity, traces, issues): only the entity is left.
            registry = er.async_get(hass)
            if entity_id := registry.async_get_entity_id("select", DOMAIN, machine["id"]):
                registry.async_remove(entity_id)
            else:
                await entity.async_remove()

    entry.async_on_unload(async_dispatcher_connect(hass, SIGNAL_MACHINE_CHANGED, on_change))

    platform = entity_platform.async_get_current_platform()
    platform.async_register_entity_service("turn_on", None, "async_turn_on")
    platform.async_register_entity_service("turn_off", None, "async_turn_off")
    platform.async_register_entity_service(
        "lock", {vol.Optional("duration"): cv.positive_time_period}, "async_lock"
    )
    platform.async_register_entity_service("unlock", None, "async_unlock")


class StateMachineEntity(RestoreEntity, SelectEntity):
    _attr_should_poll = False
    _attr_icon = "mdi:state-machine"

    def __init__(self, machine: dict[str, Any], activity: ActivityLog, traces: TraceStore) -> None:
        self._set_machine(machine)
        self._activity = activity
        self._traces = traces
        self._attr_unique_id = machine["id"]
        self._runner: MachineRunner | None = None
        self._previous: str | None = None
        self._last_transition: str | None = None
        self._error: str | None = None
        self._restored: str | None = None  # state id to start in
        self._restored_entered_at: datetime | None = None  # and when the machine entered it
        self._enabled = True
        self._locked = False
        self._locked_until: datetime | None = None  # None while locked: until unlocked
        self._unlock_timer: CALLBACK_TYPE | None = None

    def _set_machine(self, machine: dict[str, Any]) -> None:
        self._machine = machine
        self._attr_name = machine["name"]

    @property
    def _state_id(self) -> str | None:
        """The current state: the running machine's, or while it isn't running, the one to start in."""
        return self._runner.current if self._runner else self._restored

    @property
    def _entered_at(self) -> datetime | None:
        return self._runner.entered_at if self._runner else self._restored_entered_at

    @property
    def options(self) -> list[str]:
        return [s["name"] for s in self._machine["states"]]

    @property
    def current_option(self) -> str | None:
        return self._state_name(self._state_id)

    @property
    def available(self) -> bool:
        return self._error is None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {
            "machine_id": self._machine["id"],
            "state_id": self._state_id,
            "entered_at": self._entered_at.isoformat() if self._entered_at else None,
            "previous_state": self._state_name(self._previous),
            "last_transition": self._last_transition,
            "error": self._error,
            "enabled": self._enabled,
            "locked": self._locked,
            "locked_until": self._locked_until.isoformat() if self._locked_until else None,
        }

    def _state_name(self, state_id: str | None) -> str | None:
        return next((s["name"] for s in self._machine["states"] if s["id"] == state_id), None)

    def _state_named(self, name: str) -> str | None:
        return next((s["id"] for s in self._machine["states"] if s["name"] == name), None)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        if (last := await self.async_get_last_state()) is not None:
            self._enabled = last.attributes.get("enabled", True) is not False
            if last.attributes.get("locked"):
                until = dt_util.parse_datetime(last.attributes.get("locked_until") or "")
                if until is None or until > dt_util.utcnow():
                    self._set_lock(until)
            self._restored = last.attributes.get("state_id")
            self._restored_entered_at = dt_util.parse_datetime(last.attributes.get("entered_at") or "")
            if self._state_name(self._restored) is None:
                # Fall back to the name, in case the attributes are missing.
                self._restored = self._state_named(last.state)
        self.async_on_remove(async_at_started(self.hass, self._async_hass_started))

    async def _async_hass_started(self, _hass: HomeAssistant) -> None:
        if self._enabled:
            await self._async_start(self._restored, "restored" if self._restored else "initial")
        else:
            self.async_write_ha_state()

    async def async_will_remove_from_hass(self) -> None:
        self._cancel_unlock_timer()
        await self._async_stop()

    # --- off / on, lock / unlock (also the state_machine.* services) ---

    def _user_id(self) -> str | None:
        return self._context.user_id if self._context else None

    async def async_turn_off(self) -> None:
        if not self._enabled:
            return
        self._enabled = False
        await self._async_stop()
        self._log_activity({"type": "status", "status": "off", "user_id": self._user_id()})
        self.async_write_ha_state()

    async def async_turn_on(self) -> None:
        if self._enabled:
            return
        self._enabled = True
        self._log_activity({"type": "status", "status": "on", "user_id": self._user_id()})
        await self._async_start(self._restored, "turned_on")

    async def async_lock(self, duration: timedelta | None = None) -> None:
        until = dt_util.utcnow() + duration if duration else None
        self._set_lock(until)
        if self._runner is not None:
            await self._runner.async_lock()
        self._log_activity(
            {
                "type": "status",
                "status": "locked",
                "state_name": self.current_option,
                "until": until.isoformat() if until else None,
                "user_id": self._user_id(),
            }
        )
        self.async_write_ha_state()

    async def async_unlock(self, *, expired: bool = False) -> None:
        if not self._locked:
            return
        self._cancel_unlock_timer()
        self._locked, self._locked_until = False, None
        self._log_activity(
            {
                "type": "status",
                "status": "unlocked",
                "reason": "expired" if expired else None,
                "user_id": None if expired else self._user_id(),
            }
        )
        if self._runner is not None:
            await self._runner.async_unlock()
        self.async_write_ha_state()

    def _set_lock(self, until: datetime | None) -> None:
        self._cancel_unlock_timer()
        self._locked, self._locked_until = True, until
        if until is not None and self.hass is not None:
            self._unlock_timer = async_track_point_in_utc_time(self.hass, self._on_lock_expired, until)

    async def _on_lock_expired(self, _now: datetime) -> None:
        self._unlock_timer = None
        await self.async_unlock(expired=True)

    def _cancel_unlock_timer(self) -> None:
        if self._unlock_timer is not None:
            self._unlock_timer()
            self._unlock_timer = None

    async def async_set_machine(self, machine: dict[str, Any]) -> None:
        """The definition changed: restart it, staying in the current state if it still exists.

        A change to only the layout or the name doesn't restart it, so it doesn't stop running actions.
        """
        if self._runner is not None and behavior(machine) == behavior(self._machine):
            self._set_machine(machine)
            self._runner.rename(machine["name"])
            self.async_write_ha_state()
            return
        current = self._state_id
        await self._async_stop()
        # An edit may have fixed a loop or failing actions; if not, they're reported again when they happen.
        for issue_id in issue_ids(machine["id"]):
            ir.async_delete_issue(self.hass, DOMAIN, issue_id)
        self._set_machine(machine)
        if self.hass.is_running and self._enabled:
            await self._async_start(current, "edited")
        else:
            self._restored = current
        self.async_write_ha_state()

    def _log_activity(self, entry: dict[str, Any]) -> None:
        self._activity.add(self._machine["id"], entry)

    async def _async_start(self, state_id: str | None, reason: str) -> None:
        try:
            validated = await async_validate_machine(self.hass, self._machine)
        except MachineInvalid as err:
            _LOGGER.error("State machine '%s' can't run: %s", self._machine["name"], err)
            self._error = str(err)
            self._log_activity({"type": "error", "message": str(err)})
            self.async_write_ha_state()
            return
        self._error = None
        runner = MachineRunner(
            self.hass, validated, self._on_state_change, self._log_activity, self._traces
        )
        await runner.async_compile()
        self._runner = runner
        await runner.async_start(
            state_id, reason, entered_at=self._restored_entered_at, locked=self._locked
        )
        self.async_write_ha_state()

    async def _async_stop(self) -> None:
        if self._runner is not None:
            runner, self._runner = self._runner, None
            self._restored, self._restored_entered_at = runner.current, runner.entered_at
            await runner.async_stop()

    @callback
    def _on_state_change(self, change: StateChange) -> None:
        self._previous = change.previous_state_id
        self._last_transition = change.transition_id
        if change.context is not None:
            self.async_set_context(change.context)
        self.async_write_ha_state()

    async def async_select_option(self, option: str) -> None:
        state_id = self._state_named(option)
        if not self._enabled:
            raise ServiceValidationError(f"'{self.name}' is turned off: turn it on first")
        if state_id is None or self._runner is None:
            raise ServiceValidationError(f"Can't move '{self.name}' to '{option}'")
        by_user = self._user_id() is not None
        if self._locked and not by_user:
            raise ServiceValidationError(f"'{self.name}' is locked: only a user can move it")
        await self._runner.async_go_to(state_id, context=self._context, override_lock=by_user)
