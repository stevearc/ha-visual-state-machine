"""Each machine's recent activity: transitions, blocked transitions, action runs, starts and errors.

Kept in .storage (the last MAX_ENTRIES per machine), so it survives restarts. Entries carry state names as
they were at the time, since states can be renamed or deleted later.

An entry that repeats the newest one (the same apart from times and duration), e.g. a transition blocked
by its conditions every time a sensor updates, is merged into it: "time" stays the first occurrence,
"last_time" is the latest and "count" how many there were.

Entry types (all also have "time", an ISO timestamp, and when merged "last_time" and "count"):
  start       state, state_name, reason: restored | initial | edited
  transition  transition_id, from, from_name, to, to_name, trigger, trigger_idx, manual, user_id,
              on_enter (taken by checking on entering "from", not by a trigger)
  blocked     transition_id, from, from_name, to, to_name, trigger, trigger_idx   (conditions not met)
  actions     state, state_name, status: finished | stopped | error, error, duration (seconds)
              ("finished" only when the actions took at least a second)
  actions     ... also run_id, the run's trace (while it's kept: see traces.py)
  loop        path, path_names, state, state_name   (check-on-enter transitions looped; stopped in state)
  status      status: off | on | locked | unlocked, user_id; locked: state_name, until; unlocked: reason
  error       message   (the machine can't run)

Subscribers get the same events the websocket subscription sends: {"added": [entry]}, {"updated": entry}
when a repeat was merged into the newest entry (replace it), and {"entries": []} when the log is cleared.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Callable
from typing import Any

from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

STORAGE_KEY = "state_machine.activity"
STORAGE_VERSION = 1
MAX_ENTRIES = 200

type Entry = dict[str, Any]
type Subscriber = Callable[[dict[str, Any]], None]

# Fields that may differ between entries that are still repeats of each other.
_NOT_COMPARED = {"time", "last_time", "count", "duration"}


def _is_repeat(entry: Entry, last: Entry) -> bool:
    keys = (entry.keys() | last.keys()) - _NOT_COMPARED
    return all(entry.get(k) == last.get(k) for k in keys)


class ActivityLog:
    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store[dict[str, list[Entry]]] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self._entries: dict[str, deque[Entry]] = {}
        self._subscribers: dict[str, set[Subscriber]] = {}

    async def async_load(self) -> None:
        data = await self._store.async_load() or {}
        self._entries = {
            machine_id: deque(entries, maxlen=MAX_ENTRIES) for machine_id, entries in data.items()
        }

    def _save(self) -> None:
        self._store.async_delay_save(
            lambda: {machine_id: list(entries) for machine_id, entries in self._entries.items()}, 5
        )

    @callback
    def add(self, machine_id: str, entry: Entry) -> None:
        now = dt_util.utcnow().isoformat()
        entries = self._entries.setdefault(machine_id, deque(maxlen=MAX_ENTRIES))
        merged = bool(entries) and _is_repeat(entry, entries[-1])
        if merged:
            last = entries[-1]
            entry = {**last, **entry, "time": last["time"], "last_time": now, "count": last.get("count", 1) + 1}
            entries[-1] = entry
        else:
            entry = {"time": now, **entry}
            entries.append(entry)
        self._save()
        self._notify(machine_id, {"updated": entry} if merged else {"added": [entry]})

    def _notify(self, machine_id: str, event: dict[str, Any]) -> None:
        for subscriber in list(self._subscribers.get(machine_id, ())):
            subscriber(event)

    @callback
    def entries(self, machine_id: str) -> list[Entry]:
        return list(self._entries.get(machine_id, ()))

    @callback
    def subscribe(self, machine_id: str, subscriber: Subscriber) -> CALLBACK_TYPE:
        self._subscribers.setdefault(machine_id, set()).add(subscriber)

        @callback
        def unsubscribe() -> None:
            self._subscribers.get(machine_id, set()).discard(subscriber)

        return unsubscribe

    @callback
    def clear(self, machine_id: str) -> None:
        self._entries.pop(machine_id, None)
        self._save()
        self._notify(machine_id, {"entries": []})
