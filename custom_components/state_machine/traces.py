"""Traces of state actions: each run of a state's actions recorded step by step, as automations do.

Recorded with Home Assistant's own trace machinery (the same contextvars the script engine writes each
step to), so a trace shows every action's result, and which one failed and why. HA's trace websocket
API only serves automations and scripts, so these are kept here: the latest runs of each machine, in
memory (they don't survive a restart).
"""

from __future__ import annotations

from collections import OrderedDict
from typing import Any, override

from homeassistant.components.trace.models import ActionTrace
from homeassistant.core import Context

from .const import DOMAIN

STORED_TRACES = 20  # per machine


class StateTrace(ActionTrace):
    """One run of one state's actions."""

    _domain = DOMAIN

    def __init__(
        self,
        machine_id: str,
        state_id: str,
        state_name: str,
        trigger: str | None,
        config: dict[str, Any],
        context: Context,
    ) -> None:
        self.not_triggered = False  # read by ActionTrace.as_short_dict in newer HA versions
        super().__init__(machine_id, config, None, context)
        self.state_id = state_id
        self.state_name = state_name
        self.trigger = trigger

    @override
    def as_short_dict(self) -> dict[str, Any]:
        result = super().as_short_dict()
        return {**result, "state_id": self.state_id, "state_name": self.state_name, "trigger": self.trigger}


class TraceStore:
    def __init__(self) -> None:
        self._traces: dict[str, OrderedDict[str, StateTrace]] = {}

    def add(self, machine_id: str, trace: StateTrace) -> None:
        traces = self._traces.setdefault(machine_id, OrderedDict())
        traces[trace.run_id] = trace
        while len(traces) > STORED_TRACES:
            traces.popitem(last=False)

    def list(self, machine_id: str, state_id: str | None = None) -> list[dict[str, Any]]:
        """Newest first."""
        return [
            t.as_short_dict()
            for t in reversed(self._traces.get(machine_id, {}).values())
            if state_id is None or t.state_id == state_id
        ]

    def get(self, machine_id: str, run_id: str) -> StateTrace | None:
        return self._traces.get(machine_id, {}).get(run_id)

    def clear(self, machine_id: str) -> None:
        self._traces.pop(machine_id, None)
