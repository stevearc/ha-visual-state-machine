"""Machine definitions: their shape, and checks against HA's own trigger/condition/action schemas.

A machine is stored as the editor sent it, with defaults filled in by validate_structure. The HA
trigger/condition/action configs in it are kept untouched, so the editor gets back what it sent; their
validated form is only used to run the machine.

    {
      "id": "...", "name": "Hall light", "initial_state": "<state id>",
      "states": [{"id": "...", "name": "Off", "actions": [...], "rerun_on_start": false, "x": 0, "y": 0}],
      "transitions": [{"id": "...", "from": "<state id> or *", "to": "<state id>", "alias": "",
                       "triggers": [...], "after": {"minutes": 5} or null, "conditions": [...],
                       "check_on_enter": false}],
      "any_state": {"x": 0, "y": 0}
    }

A transition from "*" (ANY_STATE) is watched in every state except its target. One with "after" also fires
once the machine has been in the state that long.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

import voluptuous as vol
from voluptuous.humanize import humanize_error

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import condition as condition_helper
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import script as script_helper
from homeassistant.helpers import trigger as trigger_helper

def _name(value: Any) -> str:
    """A name that isn't blank. Kept as written (not stripped), so the editor gets back what it sent."""
    value = cv.string(value)
    if not value.strip():
        raise vol.Invalid("can't be blank")
    return value


def _duration(value: Any) -> Any:
    """A duration in any of HA's forms, longer than zero. Kept as written, as JSON has no timedelta."""
    if cv.positive_time_period(value) <= timedelta(0):
        raise vol.Invalid("must be longer than zero")
    return value


STATE_SCHEMA = vol.Schema(
    {
        vol.Required("id"): cv.string,
        vol.Required("name"): _name,
        vol.Optional("actions", default=list): vol.All(cv.ensure_list, [dict]),
        # Also run the actions when the machine starts up in this state (restart, restore or edit).
        vol.Optional("rerun_on_start", default=False): bool,
        vol.Optional("x", default=0): vol.Coerce(float),
        vol.Optional("y", default=0): vol.Coerce(float),
    }
)

TRANSITION_SCHEMA = vol.Schema(
    {
        vol.Required("id"): cv.string,
        vol.Required("from"): cv.string,
        vol.Required("to"): cv.string,
        vol.Optional("alias", default=""): str,
        vol.Optional("triggers", default=list): vol.All(cv.ensure_list, [dict]),
        # Besides the triggers: fire after this long in the state.
        vol.Optional("after", default=None): vol.Any(None, _duration),
        vol.Optional("conditions", default=list): vol.All(cv.ensure_list, [dict]),
        # Also take this transition on entering its "from" state, if the conditions hold.
        vol.Optional("check_on_enter", default=False): bool,
    }
)

ANY_STATE = "*"

MACHINE_SCHEMA = vol.Schema(
    {
        vol.Required("id"): cv.string,
        vol.Required("name"): _name,
        vol.Optional("initial_state"): vol.Any(None, cv.string),
        vol.Optional("states", default=list): [STATE_SCHEMA],
        vol.Optional("transitions", default=list): [TRANSITION_SCHEMA],
        # Where the editor draws the "any state" node.
        vol.Optional("any_state"): {
            vol.Required("x"): vol.Coerce(float),
            vol.Required("y"): vol.Coerce(float),
        },
    }
)


class MachineInvalid(HomeAssistantError):
    """A machine definition that can't be saved or run."""


@dataclass
class ValidatedState:
    id: str
    name: str
    actions: list[dict[str, Any]]
    rerun_on_start: bool
    # The actions as written (plain JSON, unlike the validated ones): shown in traces.
    raw_actions: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class ValidatedTransition:
    id: str
    from_state: str
    to_state: str
    alias: str
    triggers: list[dict[str, Any]]
    conditions: list[dict[str, Any]]
    check_on_enter: bool
    after: timedelta | None = None


@dataclass
class ValidatedMachine:
    id: str
    name: str
    initial_state: str | None
    states: dict[str, ValidatedState]
    transitions: list[ValidatedTransition]


def validate_structure(data: dict[str, Any]) -> dict[str, Any]:
    """Check the machine's own shape (not its HA configs). Returns it with defaults filled in."""
    try:
        machine = MACHINE_SCHEMA(data)
    except vol.Invalid as err:
        raise MachineInvalid(humanize_error(data, err)) from err

    ids = [s["id"] for s in machine["states"]]
    if len(set(ids)) != len(ids):
        raise MachineInvalid("Two states have the same id")
    names = [s["name"] for s in machine["states"]]
    for name in set(names):
        if names.count(name) > 1:
            raise MachineInvalid(f"Two states are named '{name}'")
    if machine.get("initial_state") and machine["initial_state"] not in ids:
        raise MachineInvalid("The initial state doesn't exist")
    for t in machine["transitions"]:
        if (t["from"] not in ids and t["from"] != ANY_STATE) or t["to"] not in ids:
            raise MachineInvalid(f"Transition {t['alias'] or t['id']} points at a missing state")
    return machine


def behavior(machine: dict[str, Any]) -> dict[str, Any]:
    """What a machine does: all but its layout and its name, which a running machine needn't restart for."""
    return {
        **{k: v for k, v in machine.items() if k not in ("name", "any_state")},
        "states": [{k: v for k, v in s.items() if k not in ("x", "y")} for s in machine.get("states", [])],
    }


async def async_validate_machine(hass: HomeAssistant, data: dict[str, Any]) -> ValidatedMachine:
    """Validate everything, including each trigger, condition and action, as an automation would."""
    machine = validate_structure(data)
    names = {s["id"]: s["name"] for s in machine["states"]} | {ANY_STATE: "Any state"}

    states: dict[str, ValidatedState] = {}
    for s in machine["states"]:
        where = f"State '{s['name']}'"
        actions = await _async_validate(
            where, "actions", s["actions"], cv.SCRIPT_SCHEMA,
            lambda c: script_helper.async_validate_actions_config(hass, c),
        )
        states[s["id"]] = ValidatedState(s["id"], s["name"], actions, s["rerun_on_start"], s["actions"])

    transitions: list[ValidatedTransition] = []
    for t in machine["transitions"]:
        where = f"Transition '{t['alias'] or names[t['from']] + ' → ' + names[t['to']]}'"
        triggers = await _async_validate(
            where, "triggers", t["triggers"], cv.TRIGGER_SCHEMA,
            lambda c: trigger_helper.async_validate_trigger_config(hass, c),
        )
        conditions = await _async_validate(
            where, "conditions", t["conditions"], cv.CONDITIONS_SCHEMA,
            lambda c: condition_helper.async_validate_conditions_config(hass, c),
        )
        transitions.append(
            ValidatedTransition(
                t["id"],
                t["from"],
                t["to"],
                t["alias"],
                triggers,
                conditions,
                t["check_on_enter"],
                None if t["after"] is None else cv.positive_time_period(t["after"]),
            )
        )

    return ValidatedMachine(
        machine["id"], machine["name"], machine.get("initial_state"), states, transitions
    )


async def _async_validate(where, what, config, schema, async_validate):
    try:
        return await async_validate(schema(config))
    except vol.Invalid as err:
        raise MachineInvalid(f"{where}, {what}: {humanize_error(config, err)}") from err
    except HomeAssistantError as err:
        raise MachineInvalid(f"{where}, {what}: {err}") from err
