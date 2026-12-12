"""Websocket API used by the panel. All commands are admin-only."""

from __future__ import annotations

import json
from typing import Any

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.json import ExtendedJSONEncoder
from homeassistant.util import yaml as yaml_util

from .const import DOMAIN
from .store import MachineStore
from .validation import MachineInvalid


@callback
def async_register_commands(hass: HomeAssistant) -> None:
    for command in (
        ws_list,
        ws_get,
        ws_create,
        ws_update,
        ws_delete,
        ws_duplicate,
        ws_export,
        ws_import,
        ws_trace_list,
        ws_trace_get,
        ws_activity_subscribe,
        ws_activity_clear,
    ):
        websocket_api.async_register_command(hass, command)


def _store(hass: HomeAssistant) -> MachineStore | None:
    entries = hass.config_entries.async_loaded_entries(DOMAIN)
    return entries[0].runtime_data if entries else None


def _entity_id(hass: HomeAssistant, machine_id: str) -> str | None:
    return er.async_get(hass).async_get_entity_id("select", DOMAIN, machine_id)


def _with_entity(hass: HomeAssistant, machine: dict[str, Any]) -> dict[str, Any]:
    return {"machine": machine, "entity_id": _entity_id(hass, machine["id"])}


def _get(store: MachineStore, machine_id: str) -> dict[str, Any]:
    machine = store.machines.get(machine_id)
    if machine is None:
        raise MachineInvalid("No such state machine")
    return machine


class _Raw(str):
    """A command's result already encoded as JSON."""


def _command(schema: dict):
    """Admin-only async command that gets the store, and turns MachineInvalid into an error."""

    def decorate(func):
        @websocket_api.require_admin
        @websocket_api.websocket_command(schema)
        @websocket_api.async_response
        async def handler(hass, connection, msg):
            store = _store(hass)
            if store is None:
                connection.send_error(msg["id"], "not_loaded", "The integration isn't loaded")
                return
            try:
                result = await func(hass, store, msg)
                if isinstance(result, _Raw):
                    connection.send_message(f'{{"id":{msg["id"]},"type":"result","success":true,"result":{result}}}')
                else:
                    connection.send_result(msg["id"], result)
            except MachineInvalid as err:
                connection.send_error(msg["id"], "invalid", str(err))

        return handler

    return decorate


@_command({vol.Required("type"): f"{DOMAIN}/list"})
async def ws_list(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    return {
        "machines": [
            {
                "id": m["id"],
                "name": m["name"],
                "entity_id": _entity_id(hass, m["id"]),
                "states": len(m["states"]),
                "transitions": len(m["transitions"]),
            }
            for m in store.machines.values()
        ]
    }


@_command({vol.Required("type"): f"{DOMAIN}/get", vol.Required("machine_id"): str})
async def ws_get(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    return _with_entity(hass, _get(store, msg["machine_id"]))


@_command({vol.Required("type"): f"{DOMAIN}/create", vol.Required("name"): vol.All(str, vol.Length(min=1))})
async def ws_create(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    return _with_entity(hass, await store.async_create(msg["name"]))


@_command(
    {
        vol.Required("type"): f"{DOMAIN}/update",
        vol.Required("machine_id"): str,
        vol.Required("machine"): dict,
    }
)
async def ws_update(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    return _with_entity(hass, await store.async_update(msg["machine_id"], msg["machine"]))


def _definition(machine: dict[str, Any]) -> dict[str, Any]:
    """What's exported and copied: everything but the id, which every machine gets its own of."""
    return {k: v for k, v in machine.items() if k != "id"}


@_command({vol.Required("type"): f"{DOMAIN}/duplicate", vol.Required("machine_id"): str})
async def ws_duplicate(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    original = _get(store, msg["machine_id"])
    copy = {**_definition(original), "name": f"{original['name']} (copy)"}
    return _with_entity(hass, await store.async_add(copy))


@_command(
    {
        vol.Required("type"): f"{DOMAIN}/export",
        vol.Required("machine_id"): str,
        vol.Optional("format", default="yaml"): vol.In(["yaml", "json"]),
    }
)
async def ws_export(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    """The machine's definition as YAML or JSON text, which import takes back."""
    definition = _definition(_get(store, msg["machine_id"]))
    if msg["format"] == "json":
        return {"text": json.dumps(definition, indent=2, ensure_ascii=False) + "\n"}
    return {"text": yaml_util.dump(definition)}


@_command({vol.Required("type"): f"{DOMAIN}/import", vol.Required("text"): str})
async def ws_import(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    """Create a machine from exported YAML or JSON (YAML takes JSON too)."""
    try:
        data = yaml_util.parse_yaml(msg["text"])
    except HomeAssistantError as err:
        raise MachineInvalid(f"Not valid YAML or JSON: {err}") from err
    # Plain types: the YAML loader's own string and mapping classes don't need to be kept.
    data = json.loads(json.dumps(data))
    if isinstance(data, dict) and not str(data.get("name") or "").strip():
        raise MachineInvalid("The state machine needs a name")
    return _with_entity(hass, await store.async_add(data))


@_command({vol.Required("type"): f"{DOMAIN}/delete", vol.Required("machine_id"): str})
async def ws_delete(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    await store.async_delete(msg["machine_id"])
    return None


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): f"{DOMAIN}/activity/subscribe", vol.Required("machine_id"): str}
)
@callback
def ws_activity_subscribe(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Sends {"entries": [...]} with the log so far, then each change as ActivityLog describes it:
    {"added": [entry]}, {"updated": entry} (replaces the newest) or {"entries": []} (cleared)."""
    store = _store(hass)
    if store is None:
        connection.send_error(msg["id"], "not_loaded", "The integration isn't loaded")
        return
    machine_id = msg["machine_id"]

    @callback
    def forward(event: dict[str, Any]) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], event))

    connection.subscriptions[msg["id"]] = store.activity.subscribe(machine_id, forward)
    connection.send_result(msg["id"])
    connection.send_message(
        websocket_api.event_message(msg["id"], {"entries": store.activity.entries(machine_id)})
    )


@_command(
    {
        vol.Required("type"): f"{DOMAIN}/trace/list",
        vol.Required("machine_id"): str,
        vol.Optional("state_id"): str,
    }
)
async def ws_trace_list(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    """The latest runs of the machine's state actions (of one state, if given), newest first."""
    return {"traces": store.traces.list(msg["machine_id"], msg.get("state_id"))}


@_command(
    {vol.Required("type"): f"{DOMAIN}/trace/get", vol.Required("machine_id"): str, vol.Required("run_id"): str}
)
async def ws_trace_get(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    """One run, step by step: {trace: {path: [step]}, config: {state, actions}, error, ...}."""
    trace = store.traces.get(msg["machine_id"], msg["run_id"])
    if trace is None:
        raise MachineInvalid("No such trace (only the latest runs are kept, until HA restarts)")
    # Variables can hold anything (State objects, datetimes): encoded as HA's own trace/get does.
    return _Raw(json.dumps(trace.as_extended_dict(), cls=ExtendedJSONEncoder, allow_nan=False))


@_command({vol.Required("type"): f"{DOMAIN}/activity/clear", vol.Required("machine_id"): str})
async def ws_activity_clear(hass: HomeAssistant, store: MachineStore, msg: dict) -> Any:
    store.activity.clear(msg["machine_id"])
    return None
