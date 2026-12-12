"""Runs one state machine.

Only the transitions leaving the current state, and the "any state" transitions not targeting it, have
their triggers attached.

On entering a state, its "check on enter" transitions (then the any-state ones) are checked too: the first
whose conditions hold is taken at once, and so on from the next state. See _settle. When one fires and its
conditions pass, the machine leaves the state (stopping any of its actions still running), enters the
target state, attaches the target's outgoing triggers, and then runs the target's actions.

A trigger with a duration ("changed to off, for 30 min", "occupancy cleared for 10 min") also counts time from
before the state was entered, or the machine unlocked: see _held_triggers.

A transition with "after" fires once the machine has been in the state that long, counted from when the
state was entered (entered_at, which the entity keeps over restarts): see _after_timers.

A locked machine stays in its state: no triggers are attached and nothing moves it (its actions keep
running), except a user choosing a state (async_go_to with override_lock). It then stays locked in exactly
that state: its actions run, but its check-on-enter transitions aren't followed. Unlocking checks the
check-on-enter transitions, to catch up with what changed meanwhile.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import partial
import logging
from typing import Any

from homeassistant.core import CALLBACK_TYPE, Context, HomeAssistant, State, callback
from homeassistant.exceptions import ConditionError
from homeassistant.helpers import condition as condition_helper
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers import template
from homeassistant.helpers import trigger as trigger_helper
from homeassistant.helpers.event import (
    async_call_later,
    async_track_state_change_event,
    process_state_match,
)
from homeassistant.helpers.script import Script, script_stack_cv
from homeassistant.helpers.target import TargetSelection, async_extract_referenced_entity_ids
from homeassistant.helpers.trace import TraceElement, trace_append_element, trace_get, trace_path
from homeassistant.loader import async_get_integration
from homeassistant.util import dt as dt_util

from .const import DOMAIN, PANEL_URL_PATH, actions_issue_id, loop_issue_id
from .traces import StateTrace, TraceStore
from .validation import ANY_STATE, ValidatedMachine, ValidatedState, ValidatedTransition

_LOGGER = logging.getLogger(__package__)

# A chain of check-on-enter transitions longer than this is treated as a loop, even without a repeat.
MAX_CHAIN = 50


@dataclass
class _Held:
    """Something a trigger with a duration counts on that held already: see MachineRunner._held_triggers."""

    since: datetime  # it has held at least since then
    still: Callable[[], State | None]  # the state to fire with, or None once it no longer holds
    watch: set[str]  # the entities it depends on


@dataclass
class _Transition:
    config: ValidatedTransition
    conditions: Any  # ConditionsChecker, or None when there are no conditions


@dataclass
class _ActionRun:
    state_id: str
    stopped: bool = False


@dataclass
class _Settled:
    """Where a chain of check-on-enter transitions ended."""

    state_id: str
    transition_id: str | None = None  # the last one taken; None if none was
    variables: dict[str, Any] | None = None

    @property
    def moved(self) -> bool:
        return self.transition_id is not None


@dataclass
class StateChange:
    """What the entity needs to show after a transition."""

    state_id: str | None
    previous_state_id: str | None
    transition_id: str | None
    context: Context | None


class MachineRunner:
    def __init__(
        self,
        hass: HomeAssistant,
        machine: ValidatedMachine,
        on_change: Callable[[StateChange], None],
        activity: Callable[[dict[str, Any]], None],
        traces: TraceStore,
    ) -> None:
        self.hass = hass
        self.machine = machine
        self._on_change = on_change
        self._activity = activity
        self._traces = traces
        # The state whose failed actions are reported in Repairs: its next clean run clears it.
        self._failed_state: str | None = None
        # The current state's action run, so leaving the state can mark it stopped.
        self._run: _ActionRun | None = None
        self._logger = _LOGGER.getChild(machine.id)
        self._scripts: dict[str, Script] = {}
        self._transitions: dict[str, list[_Transition]] = {}
        self._detach: CALLBACK_TYPE | None = None
        self._generation = 0  # bumped on every state change; stale trigger callbacks check it
        self._lock = asyncio.Lock()
        self._running = False
        self.locked = False
        self.current: str | None = None
        self.entered_at: datetime | None = None  # when the current state was entered

    def _name(self, state_id: str | None = None) -> str:
        if state_id and state_id in self.machine.states:
            return f"{self.machine.name}: {self.machine.states[state_id].name}"
        return self.machine.name

    async def async_compile(self) -> None:
        for state in self.machine.states.values():
            self._scripts[state.id] = Script(
                self.hass,
                state.actions,
                self._name(state.id),
                DOMAIN,
                running_description="state actions",
                script_mode="restart",
                logger=self._logger,
            )
        for t in self.machine.transitions:
            conditions = None
            if t.conditions:
                conditions = await condition_helper.async_conditions_from_config(
                    self.hass, t.conditions, self._logger, f"{self.machine.name} transition"
                )
            self._transitions.setdefault(t.from_state, []).append(_Transition(t, conditions))

    async def async_start(
        self, state_id: str | None, reason: str, *, entered_at: datetime | None = None, locked: bool = False
    ) -> None:
        """Start in a state (startup, restore, or after an edit). Locked: start there and stay.

        entered_at is when the machine entered that state, if it was already in it: "after" times go on
        counting from then.

        Its actions only run if the state says so (rerun_on_start), for actions that set things up or keep
        running (waits, loops), which a restart or edit cuts off. Check-on-enter transitions are checked:
        if one is taken, the state it ends in runs its actions as after any transition.
        """
        if state_id not in self.machine.states:
            state_id = self.machine.initial_state
            reason = "initial"
            entered_at = None
        self._activity(
            {
                "type": "start",
                "state": state_id,
                "state_name": self.machine.states[state_id].name if state_id else None,
                "reason": reason,
            }
        )
        async with self._lock:
            self._running = True
            self.locked = locked
            self._generation += 1
            if state_id is None:
                return  # no states at all
            self.entered_at = entered_at or dt_util.utcnow()
            settled = _Settled(state_id) if locked else self._settle(state_id)
            change = StateChange(settled.state_id, state_id, settled.transition_id, None)
            run = await self._async_enter(settled.state_id, change if settled.moved else None)
        self._logger.debug("Started in %s", self._name(self.current))
        if settled.moved:
            self._start_actions(run, state_id, settled.variables, None)
        elif self.machine.states[run.state_id].rerun_on_start:
            started = {"platform": "machine_start", "id": "machine_start", "idx": None, "description": reason}
            self._start_actions(run, None, {"trigger": started}, None)

    async def async_lock(self) -> None:
        """Stay in the current state: detach its triggers. Its actions keep running."""
        async with self._lock:
            if not self._running or self.locked:
                return
            self.locked = True
            self._generation += 1  # a trigger already on its way is dropped
            self._detach_triggers()

    async def async_unlock(self) -> None:
        """Carry on from the current state, taking its check-on-enter transitions if they now hold."""
        async with self._lock:
            if not self._running or not self.locked:
                return
            self.locked = False
            self._generation += 1
            previous = self.current
            if previous is None:
                return
            settled = self._settle(previous)
            if not settled.moved:
                # Still in the same state, whose actions are still running: only watch its transitions again.
                await self._async_attach(previous)
                return
            await self._async_leave()
            run = await self._async_enter(
                settled.state_id, StateChange(settled.state_id, previous, settled.transition_id, None)
            )
        self._start_actions(run, previous, settled.variables, None)

    async def async_stop(self) -> None:
        async with self._lock:
            self._running = False
            self._generation += 1
            self._detach_triggers()
            for script in self._scripts.values():
                await script.async_stop()
        for transitions in self._transitions.values():
            for t in transitions:
                if t.conditions is not None:
                    t.conditions.async_unload()
        self._transitions.clear()

    async def async_go_to(
        self,
        state_id: str,
        *,
        context: Context | None = None,
        variables: dict[str, Any] | None = None,
        transition_id: str | None = None,
        generation: int | None = None,
        override_lock: bool = False,
    ) -> None:
        """Leave the current state and enter state_id (or wherever its check-on-enter transitions lead),
        running the actions of the state it ends in.

        A locked machine only moves with override_lock, and then to state_id itself, staying locked.

        The move runs in its own task, so cancelling the caller doesn't interrupt it halfway. The caller
        may be the current state's own actions (a `select.select_option` on this machine, e.g. after a
        delay): leaving the state stops those actions, which cancels the service call that is waiting
        here, and that must not stop the move with the triggers detached and the state not yet changed.
        """
        task = self.hass.async_create_task(
            self._async_go_to(
                state_id,
                context=context,
                variables=variables,
                transition_id=transition_id,
                generation=generation,
                override_lock=override_lock,
            ),
            f"{DOMAIN} {self._name()} go to {state_id}",
            eager_start=True,
        )
        await asyncio.shield(task)

    async def _async_go_to(
        self,
        state_id: str,
        *,
        context: Context | None,
        variables: dict[str, Any] | None,
        transition_id: str | None,
        generation: int | None,
        override_lock: bool,
    ) -> None:
        async with self._lock:
            if not self._running or (self.locked and not override_lock):
                return
            if generation is not None and generation != self._generation:
                return  # another transition won the race
            self._generation += 1
            previous = self.current
            await self._async_leave()
            self._log_transition(
                "transition",
                transition_id,
                previous,
                state_id,
                (variables or {}).get("trigger"),
                manual=transition_id is None,
                user_id=context.user_id if context else None,
            )
            settled = _Settled(state_id) if self.locked else self._settle(state_id, context)
            if settled.moved:
                transition_id, variables = settled.transition_id, settled.variables
            self._logger.debug("%s → %s", self._name(previous), self.machine.states[settled.state_id].name)
            run = await self._async_enter(
                settled.state_id, StateChange(settled.state_id, previous, transition_id, context)
            )
        self._start_actions(run, previous, variables, context)

    async def _async_leave(self) -> None:
        """Leave the current state: detach its triggers and stop its actions (a stop, not a failure)."""
        self._detach_triggers()
        if self._run is not None:
            self._run.stopped = True
            self._run = None
        if self.current is not None:
            await self._scripts[self.current].async_stop()

    async def _async_enter(self, state_id: str, change: StateChange | None) -> _ActionRun:
        """Make state_id current, tell the entity (if it's a change to show), and watch its transitions
        (unless locked). Returns its new action run, for the caller to start once the lock is released."""
        self.current = state_id
        if change is not None:
            self.entered_at = dt_util.utcnow()
            self._on_change(change)
        if not self.locked:
            await self._async_attach(state_id)
        self._run = _ActionRun(state_id)
        return self._run

    def _start_actions(
        self,
        run: _ActionRun,
        previous: str | None,
        variables: dict[str, Any] | None,
        context: Context | None,
    ) -> None:
        state_id = run.state_id
        if not self.machine.states[state_id].actions:
            return
        run_vars = {
            **(variables or {}),
            "machine": {
                "id": self.machine.id,
                "name": self.machine.name,
                "from_state": self.machine.states[previous].name if previous else None,
                "to_state": self.machine.states[state_id].name,
            },
        }
        # Like HA's automations, run in a new context that refers to the one that led here but has no user:
        # what the actions do isn't the user's own doing, so it can't move a locked machine (see select.py).
        actions_context = Context(parent_id=context.id if context else None)
        self.hass.async_create_task(
            self._async_run_actions(run, run_vars, actions_context),
            f"{DOMAIN} {self._name(state_id)} actions",
            eager_start=True,
        )

    def _settle(self, state_id: str, context: Context | None = None) -> _Settled:
        """Follow check-on-enter transitions from state_id as far as they lead.

        Each step is logged. The machine passes through the states in between without running their
        actions. A step back into a state already passed through would loop forever (the conditions see
        the same world each time), so the chain stops before it and the loop is reported.
        """
        path = [state_id]
        settled = _Settled(state_id)
        while (t := self._first_on_enter(settled.state_id)) is not None:
            to = t.config.to_state
            if to in path or len(path) > MAX_CHAIN:
                self._report_loop([*path, to])
                break
            self._log_transition(
                "transition",
                t.config.id,
                settled.state_id,
                to,
                None,
                manual=False,
                on_enter=True,
                user_id=context.user_id if context else None,
            )
            settled = _Settled(to, t.config.id, {"trigger": self._on_enter_trigger(settled.state_id)})
            path.append(to)
        return settled

    def _on_enter_trigger(self, state_id: str) -> dict[str, Any]:
        """The `trigger` variable for check-on-enter conditions and the actions after them."""
        return {
            "platform": "check_on_enter",
            "id": "check_on_enter",
            "idx": None,
            "description": f"entering {self.machine.states[state_id].name}",
        }

    def _any_state(self, state_id: str) -> list[_Transition]:
        """The any-state transitions that apply in state_id: all but those to it."""
        return [t for t in self._transitions.get(ANY_STATE, []) if t.config.to_state != state_id]

    def _first_on_enter(self, state_id: str) -> _Transition | None:
        candidates = [
            *(t for t in self._transitions.get(state_id, []) if t.config.check_on_enter),
            *(
                t
                for t in self._any_state(state_id)
                if t.config.check_on_enter
            ),
        ]
        variables = {"trigger": self._on_enter_trigger(state_id)}
        for t in candidates:
            if t.conditions is None or t.conditions(variables):
                return t
        return None

    def _report_loop(self, path: list[str]) -> None:
        names = [self.machine.states[s].name for s in path]
        stopped = names[-2]
        self._logger.warning(
            "State machine '%s': check-on-enter transitions loop (%s); stopped in %s",
            self.machine.name,
            " → ".join(names),
            stopped,
        )
        self._activity(
            {
                "type": "loop",
                "path": path,
                "path_names": names,
                "state": path[-2],
                "state_name": stopped,
            }
        )
        ir.async_create_issue(
            self.hass,
            DOMAIN,
            loop_issue_id(self.machine.id),
            is_fixable=False,
            is_persistent=False,
            severity=ir.IssueSeverity.WARNING,
            translation_key="check_on_enter_loop",
            translation_placeholders={
                "machine": self.machine.name,
                "loop": " → ".join(names),
                "state": stopped,
                "url": f"/{PANEL_URL_PATH}/edit/{self.machine.id}",
            },
        )

    async def _async_run_actions(self, run: _ActionRun, run_vars: dict[str, Any], context: Context) -> None:
        status, error = "finished", None
        started = time.monotonic()
        state = self.machine.states[run.state_id]
        trigger = (run_vars.get("trigger") or {}).get("description")
        # Traced as an automation's actions are: this task has its own copy of the trace contextvars,
        # which the script engine records each step in.
        trace = StateTrace(
            self.machine.id,
            state.id,
            state.name,
            trigger,
            {"state": state.name, "actions": state.raw_actions},
            context,
        )
        self._traces.add(self.machine.id, trace)
        trace.set_trace(trace_get())
        trace_append_element(TraceElement(run_vars, "trigger"))
        script_stack_cv.set([])
        try:
            with trace_path("action"):
                await self._scripts[run.state_id].async_run(run_vars, context)
        except asyncio.CancelledError:
            if not run.stopped:
                raise
        except Exception as err:  # noqa: BLE001 - the script has logged it; record it too
            status, error = "error", str(err) or type(err).__name__
            trace.set_error(err)
        finally:
            trace.finished()
        if run.stopped and status != "error":
            status = "stopped"
        if status == "error":
            self._report_failure(state, error, trace)
        elif status == "finished" and self._failed_state == state.id:
            self._failed_state = None
            ir.async_delete_issue(self.hass, DOMAIN, actions_issue_id(self.machine.id))
        duration = round(time.monotonic() - started, 1)
        if status == "finished" and duration < 1:
            return  # instant actions finishing is the normal case; logging it is just noise
        self._activity(
            {
                "type": "actions",
                "state": run.state_id,
                "state_name": state.name,
                "status": status,
                "error": error,
                "duration": duration,
                "run_id": trace.run_id,
            }
        )

    def _report_failure(self, state: ValidatedState, error: str | None, trace: StateTrace) -> None:
        """Raise (or update) the machine's Repairs issue for failed actions."""
        self._failed_state = state.id
        ir.async_create_issue(
            self.hass,
            DOMAIN,
            actions_issue_id(self.machine.id),
            is_fixable=False,
            is_persistent=False,
            severity=ir.IssueSeverity.ERROR,
            translation_key="actions_failed",
            translation_placeholders={
                "machine": self.machine.name,
                "state": state.name,
                "step": _failed_step(state.raw_actions, trace),
                "error": error or "unknown error",
                "url": f"/{PANEL_URL_PATH}/edit/{self.machine.id}",
            },
        )

    def _log_transition(
        self,
        kind: str,
        transition_id: str | None,
        from_id: str | None,
        to_id: str,
        trigger: dict[str, Any] | None,
        **extra: Any,
    ) -> None:
        """A "transition" (taken) or "blocked" (conditions not met) activity entry."""
        states = self.machine.states
        self._activity(
            {
                "type": kind,
                "transition_id": transition_id,
                "from": from_id,
                "from_name": states[from_id].name if from_id in states else None,
                "to": to_id,
                "to_name": states[to_id].name,
                "trigger": (trigger or {}).get("description"),
                "trigger_idx": (trigger or {}).get("idx"),
                **extra,
            }
        )

    def _detach_triggers(self) -> None:
        if self._detach is not None:
            self._detach()
            self._detach = None

    async def _async_attach(self, state_id: str) -> None:
        """Watch the transitions out of state_id. Called with the lock held, so the generation is fixed:
        a trigger that fires after the next state change sees a newer one, and is dropped."""
        generation = self._generation
        removers: list[CALLBACK_TYPE] = []
        transitions = self._transitions.get(state_id, []) + self._any_state(state_id)
        for t in transitions:
            if not t.config.triggers:
                continue
            remove = await trigger_helper.async_initialize_triggers(
                self.hass,
                t.config.triggers,
                self._make_action(t, generation),
                DOMAIN,
                self._name(state_id),
                self._log,
            )
            if remove is not None:
                removers.append(remove)
            removers.extend(await self._held_triggers(t, generation))
        removers.extend(self._after_timers(state_id, transitions, generation))

        def detach() -> None:
            for remove in removers:
                remove()

        self._detach = detach

    def _after_timers(
        self, state_id: str, transitions: list[_Transition], generation: int
    ) -> list[CALLBACK_TYPE]:
        """Fire the transitions with "after" once the machine has been in state_id that long.

        At once if it already has: the time went by while it was locked, turned off or HA was down. The
        shortest go first, so if several are overdue the one that would have been taken is.
        """
        removers: list[CALLBACK_TYPE] = []
        timed = [(t.config.after, t) for t in transitions if t.config.after is not None]
        for after, t in sorted(timed, key=lambda x: x[0]):
            trigger = {
                "platform": "after",
                "id": "after",
                "idx": None,
                "for": after,
                "description": f"being in {self.machine.states[state_id].name} for {_duration_text(after)}",
            }
            left = (self.entered_at + after - dt_util.utcnow()).total_seconds()
            fire = self._fire_after(self._make_action(t, generation), trigger)
            removers.append(async_call_later(self.hass, max(left, 0), fire))
        return removers

    def _fire_after(self, action, trigger: dict[str, Any]):
        @callback
        def fire(_now: datetime) -> None:
            self.hass.async_create_task(action({"trigger": trigger}, Context()))

        return fire

    async def _held_triggers(self, t: _Transition, generation: int) -> list[CALLBACK_TYPE]:
        """Fire "became X, for N" triggers whose entity was already X on entering the state.

        HA's triggers only start counting at a change they see, so an entity that became X before the state
        was entered (or while the machine was locked) would never fire them. In a state machine "for N" means
        "has been X for N": so wait out what's left of N, and if it's X all that time, fire as the trigger
        would have. Once it isn't, the rest is the trigger's own business.

        Covers the state and numeric_state triggers, and all of HA's entity triggers with a duration
        (occupancy.cleared, door.opened, power.crossed_threshold, ...). HA doesn't keep since when a number
        has been past a limit, or an attribute had its value, only when it last changed: those count from
        there, so they can fire late (by N at most), but not early.

        Not covered: the state trigger with a "from" (what the entity changed from isn't known) or on an
        attribute, template triggers and device triggers.
        """
        removers: list[CALLBACK_TYPE] = []
        action = self._make_action(t, generation)
        for idx, trig in enumerate(t.config.triggers):
            if not trig.get("enabled", True):
                continue
            key = trig.get("trigger", trig.get("platform"))
            duration = (trig.get("options") or {}).get("for") if "." in key else trig.get("for")
            if not duration:
                continue
            try:
                period = cv.positive_time_period(template.render_complex(duration, {}))
            except Exception:  # noqa: BLE001 - a template HA would also fail to render
                continue
            if not period:
                continue
            if key == "state":
                held = self._held_state_trigger(trig)
            elif key == "numeric_state":
                held = self._held_numeric_trigger(trig)
            elif "." in key:
                held = await self._held_entity_trigger(key, trig)
            else:
                continue
            removers.extend(self._wait_held(action, key, trig, idx, h, period) for h in held)
        return removers

    def _held_state_trigger(self, trig: dict[str, Any]) -> list[_Held]:
        if trig.get("attribute") is not None:
            return []
        if trig.get("from") is not None or trig.get("not_from") is not None:
            return []
        if trig.get("to") is not None:
            matches = process_state_match(trig["to"])
        elif trig.get("not_to") is not None:
            matches = process_state_match(trig["not_to"], invert=True)
        else:
            return []  # any change: nothing to have been in

        def still(start: State) -> State | None:
            # Any change, even to another state that matches, starts HA's count over.
            state = self.hass.states.get(start.entity_id)
            return state if state is not None and state.last_changed == start.last_changed else None

        states = (self.hass.states.get(e) for e in cv.ensure_list(trig["entity_id"]))
        return [
            _Held(s.last_changed, partial(still, s), {s.entity_id})
            for s in states
            if s is not None and matches(s.state)
        ]

    def _held_numeric_trigger(self, trig: dict[str, Any]) -> list[_Held]:
        above, below = trig.get("above"), trig.get("below")
        value_template, attribute = trig.get("value_template"), trig.get("attribute")
        limits = self._entities_in([above, below])

        def still(entity_id: str) -> State | None:
            try:
                holds = condition_helper.async_numeric_state(
                    self.hass, entity_id, below, above, value_template, None, attribute
                )
            except ConditionError:  # not a number, or unavailable
                return None
            return self.hass.states.get(entity_id) if holds else None

        held = []
        for entity_id in cv.ensure_list(trig["entity_id"]):
            if (state := still(entity_id)) is None:
                continue
            state_only = value_template is None and attribute is None
            since = state.last_changed if state_only else state.last_updated
            held.append(_Held(self._latest(since, limits), partial(still, entity_id), {entity_id, *limits}))
        return held

    async def _held_entity_trigger(self, key: str, trig: dict[str, Any]) -> list[_Held]:
        """For triggers like occupancy.cleared, which count for each entity, or for the first or all of them."""
        if not trig.get("target"):
            return []
        options = trig.get("options") or {}
        domain, _, name = key.partition(".")
        platform = await (await async_get_integration(self.hass, domain)).async_get_platform("trigger")
        if not hasattr(platform, "async_get_triggers"):
            return []
        trigger_cls = (await platform.async_get_triggers(self.hass)).get(name)
        base = trigger_helper.EntityTriggerBase
        if trigger_cls is None or not issubclass(trigger_cls, base):
            return []
        if trigger_cls.is_valid_state is base.is_valid_state:
            return []  # any change: nothing to have been in
        # Only to ask it which entities and states it takes: HA attaches its own.
        trigger = trigger_cls(
            self.hass, trigger_helper.TriggerConfig(key=key, target=trig["target"], options=options)
        )
        selected = async_extract_referenced_entity_ids(
            self.hass,
            TargetSelection(trig["target"]),
            expand_group=False,
            primary_entities_only=trigger._primary_entities_only,  # noqa: SLF001
        )
        entity_ids = trigger.entity_filter(selected.referenced | selected.indirectly_referenced)
        limits = self._entities_in(options)
        state_only = issubclass(
            trigger_cls,
            (
                trigger_helper.EntityTargetStateTriggerBase,
                trigger_helper.EntityTransitionTriggerBase,
                trigger_helper.EntityOriginStateTriggerBase,
                trigger_helper.EntityNumericalStateTriggerBase,
            ),
        )

        def since(state: State) -> datetime:
            """When it last changed, in any way that could have made it match."""
            spec = trigger._domain_specs[state.domain]  # noqa: SLF001
            # Binary sensors have nothing but their state; other triggers may look at attributes.
            by_state = state.domain == "binary_sensor" or (state_only and spec.value_source is None)
            return self._latest(state.last_changed if by_state else state.last_updated, limits)

        def matching(ids: set[str]) -> list[State]:
            states = (self.hass.states.get(e) for e in ids)
            return [s for s in states if s is not None and trigger.count_matches([s.entity_id])[0]]

        def still_any(ids: set[str]) -> State | None:
            return max(matching(ids), key=since, default=None)

        def still_all() -> State | None:
            matches, included = trigger.count_matches(entity_ids)
            return still_any(entity_ids) if matches == included else None

        watch = entity_ids | limits
        match options.get("behavior"):
            case "all":
                return [_Held(since(s), still_all, watch)] if (s := still_all()) else []
            case "first":
                if not (states := matching(entity_ids)):
                    return []
                return [_Held(min(since(s) for s in states), partial(still_any, entity_ids), watch)]
        return [
            _Held(since(s), partial(still_any, {s.entity_id}), {s.entity_id, *limits})
            for s in matching(entity_ids)
        ]

    def _entities_in(self, config: Any) -> set[str]:
        """The entities in a trigger's options: limits can be another entity's value."""
        if isinstance(config, dict):
            config = list(config.values())
        if isinstance(config, list):
            return {e for item in config for e in self._entities_in(item)}
        return {config} if isinstance(config, str) and self.hass.states.get(config) else set()

    def _latest(self, since: datetime, limits: set[str]) -> datetime:
        """since, or when one of the limits changed if that's later."""
        states = (self.hass.states.get(e) for e in limits)
        return max([since, *(s.last_updated for s in states if s is not None)])

    def _wait_held(
        self, action, key: str, trig: dict[str, Any], idx: int, held: _Held, period: timedelta
    ) -> CALLBACK_TYPE:
        """Fire once it has held for the period, unless it stops holding first."""
        removers: list[CALLBACK_TYPE] = []

        @callback
        def cancel() -> None:
            while removers:
                removers.pop()()

        @callback
        def changed(_event: Any) -> None:
            if held.still() is None:
                cancel()

        @callback
        def fire(_now: datetime) -> None:
            current = held.still()
            cancel()
            if current is None:
                return
            trigger = {
                "id": trig.get("id", str(idx)),
                "idx": str(idx),
                "alias": trig.get("alias"),
                "platform": key,
                "entity_id": current.entity_id,
                "from_state": None,
                "to_state": current,
                "for": period,
                "description": f"state of {current.entity_id}",
            }
            if key == "state":
                trigger["attribute"] = None
            elif key == "numeric_state":
                trigger |= {"above": trig.get("above"), "below": trig.get("below")}
            self.hass.async_create_task(action({"trigger": trigger}, Context()))

        left = (held.since + period - dt_util.utcnow()).total_seconds()
        removers.append(async_track_state_change_event(self.hass, held.watch, changed))
        removers.append(async_call_later(self.hass, max(left, 0), fire))
        return cancel

    def _make_action(self, t: _Transition, generation: int):
        async def action(run_variables: dict[str, Any], context: Context | None = None) -> None:
            if generation != self._generation:
                return
            if t.conditions is not None and not t.conditions(run_variables):
                self._logger.debug("Transition %s: conditions not met", t.config.id)
                self._log_transition(
                    "blocked", t.config.id, self.current, t.config.to_state, run_variables.get("trigger")
                )
                return
            await self.async_go_to(
                t.config.to_state,
                context=context,
                variables=run_variables,
                transition_id=t.config.id,
                generation=generation,
            )

        return action

    def _log(self, level: int, msg: str, **kwargs: Any) -> None:
        self._logger.log(level, "%s: %s", self.machine.name, msg, **kwargs)

    def rename(self, name: str) -> None:
        """The machine was renamed: no need to restart for that, only to use the new name."""
        self.machine.name = name
        for state_id, script in self._scripts.items():
            script.name = self._name(state_id)


def _duration_text(duration: timedelta) -> str:
    """For people: "1 h 30 min"."""
    minutes, seconds = divmod(duration.total_seconds(), 60)
    hours, minutes = divmod(int(minutes), 60)
    days, hours = divmod(hours, 24)
    parts = [(days, "d"), (hours, "h"), (minutes, "min"), (seconds, "s")]
    return " ".join(f"{n:g} {unit}" for n, unit in parts if n)


def _failed_step(actions: list[dict[str, Any]], trace: StateTrace) -> str:
    """Which step of a failed run failed, for people: 'step 2 ("Announce arrival")'."""
    failed = [
        path
        for path, elements in trace.as_extended_dict()["trace"].items()
        if path.startswith("action/") and any("error" in e for e in elements)
    ]
    if not failed:
        return "an unknown step"
    path = failed[-1]  # the innermost: a step inside a choose or if fails its parents too
    segs = path.split("/")[1:]
    node: Any = actions
    for seg in segs:
        if isinstance(node, list) and not seg.isdigit():
            continue  # a name for the list's items, as "condition" in if/condition/0
        try:
            node = node[int(seg)] if seg.isdigit() else node[seg]
        except (KeyError, IndexError, TypeError):
            node = None
            break
    where = f"step {int(segs[0]) + 1}"
    if isinstance(node, dict):
        label = node.get("alias") or node.get("action") or node.get("service") or next(iter(node), None)
        if label:
            return f'{where} ("{label}")'
    return where
