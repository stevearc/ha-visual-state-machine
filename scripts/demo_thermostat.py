#!/usr/bin/env python3
"""Create the "Living room climate" sample machine on the dev Home Assistant.

The day is a cycle, Morning → Day → Night → Morning, and each period has its own motion handling:

  Morning         heat, 68°F
  Day: Occupied   70°F  ─ no motion for 30 min →  Day: Vacant    65°F  ─ motion → back
  Night: Asleep   62°F  ─ motion →                Night: Up      66°F  ─ no motion for 10 min → back
  (Day: Occupied → Night: Up and Day: Vacant → Night: Asleep at the end of the day)
  Away            58°F, from any state while away mode is on; "Home" goes back to Morning

The periods are Schedule helpers, which this script creates (or resets) in Settings → Helpers:
"Time of day: Morning" (6:30–9:00), "...: Daytime" (9:00–23:00) and "...: Night" (23:00–6:30). Motion is
input_boolean.living_room_motion; away is input_boolean.away_mode (on a real HA, presence, e.g. zone.home
dropping to 0).

How it fits together:
- Day hands over to Night by occupancy: Day: Occupied → Night: Up (then Asleep after 10 minutes without
  motion), Day: Vacant → Night: Asleep.
- A period ends when its schedule is off and another one is on. Two schedules that change together
  (morning off, daytime on) do so in no fixed order, so for an instant none is on; "another one is on"
  keeps the machine from running round the cycle then. Schedules change on the minute, so this is
  checked every minute at 30 seconds past, which never lands in that instant; a period starts up to a
  minute late. Every state of the period has the transition, so it doesn't matter whether Day is
  Occupied or Vacant when it ends.
- The "period ends" transitions are also checked on entering. So after a restart, an edit, or coming
  home, the machine walks round the cycle until it's in the current period: back home at 22:00, it goes
  Morning (over) → Day: Occupied (current), and stops. The states it passes through don't run their
  actions.
- The motion transitions are checked on entering too: entering Day with nobody around for 30 minutes
  goes straight on to Day: Vacant.
- "No motion for N" is the trigger "motion turned off, for N" and the condition "motion is off, for at
  least N". In a state machine, that trigger counts from when motion stopped even if that was before the
  state was entered. (HA resets "last changed" on a restart, so after one the countdown starts again.)

  demo_thermostat.py           create it
  demo_thermostat.py --fast    with the no-motion delays in seconds instead of minutes, to try it out
"""

import json
import subprocess
import sys
from pathlib import Path

HADEV = str(Path(__file__).parent / "hadev.py")
THERMOSTAT = "climate.living_room"
MOTION = "input_boolean.living_room_motion"
AWAY = "input_boolean.away_mode"
# Schedule helper id → its name and on-blocks.
SCHEDULES = {
    "time_of_day_morning": ("Time of day: Morning", [("06:30:00", "09:00:00")]),
    "time_of_day_daytime": ("Time of day: Daytime", [("09:00:00", "23:00:00")]),
    "time_of_day_night": ("Time of day: Night", [("00:00:00", "06:30:00"), ("23:00:00", "24:00:00")]),
}
DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
FAST = "--fast" in sys.argv
UNIT = "seconds" if FAST else "minutes"
UNIT_SHORT = "s" if FAST else "min"
# Every minute, at 30 seconds past (off the minute, when schedules change).
EVERY_MINUTE = {"trigger": "time_pattern", "minutes": "/1", "seconds": 30}


def ws(msg: dict) -> dict:
    return json.loads(subprocess.check_output([HADEV, "ws", json.dumps(msg)]))


def state(id: str, name: str, x: int, y: int, temperature: int, heat: bool = False) -> dict:
    actions = []
    if heat:
        actions.append(
            {
                "alias": "Heat",
                "action": "climate.set_hvac_mode",
                "target": {"entity_id": THERMOSTAT},
                "data": {"hvac_mode": "heat"},
            }
        )
    actions.append(
        {
            "alias": f"{temperature}°F",
            "action": "climate.set_temperature",
            "target": {"entity_id": THERMOSTAT},
            "data": {"temperature": temperature},
        }
    )
    # Run the actions when the machine starts up here too, so a restart or edit sets the thermostat.
    return {"id": id, "name": name, "x": x, "y": y, "rerun_on_start": True, "actions": actions}


def transition(id: str, frm: str, to: str, alias: str, triggers: list, conditions: list) -> dict:
    return {
        "id": id,
        "from": frm,
        "to": to,
        "alias": alias,
        "triggers": triggers,
        "conditions": conditions,
        "check_on_enter": True,
    }


def period_ends(frm: str, to: str, period: str, next_period: str) -> dict:
    """Leave `period` once its schedule is off and another's on: checked every minute, and on entering."""
    others = [f"schedule.time_of_day_{p}" for p in ("morning", "daytime", "night") if p != period]
    return transition(
        f"t_{frm}_ends",
        frm,
        to,
        f"{next_period.capitalize()} starts",
        [EVERY_MINUTE],
        [
            {"condition": "state", "entity_id": f"schedule.time_of_day_{period}", "state": "off"},
            {"condition": "state", "entity_id": others, "state": "on", "match": "any"},
        ],
    )


def motion_pair(prefix: str, active: str, idle: str, delay: int) -> list[dict]:
    """Motion moves idle → active; no motion for `delay` moves active → idle."""
    held = {UNIT: delay}
    return [
        transition(
            f"t_{prefix}_motion",
            idle,
            active,
            "Motion",
            [{"trigger": "state", "entity_id": MOTION, "to": "on"}],
            [{"condition": "state", "entity_id": MOTION, "state": "on"}],
        ),
        transition(
            f"t_{prefix}_still",
            active,
            idle,
            f"No motion for {delay} {UNIT_SHORT}",
            [{"trigger": "state", "entity_id": MOTION, "to": "off", "for": held}],
            [{"condition": "state", "entity_id": MOTION, "state": "off", "for": held}],
        ),
    ]


existing = {s["id"] for s in ws({"type": "schedule/list"})}
for id, (name, blocks) in SCHEDULES.items():
    days = {day: [{"from": f, "to": t} for f, t in blocks] for day in DAYS}
    if id in existing:
        ws({"type": "schedule/update", "schedule_id": id, "name": name, **days})
    else:
        ws({"type": "schedule/create", "name": name, "icon": "mdi:clock-outline", **days})

machine = ws({"type": "state_machine/create", "name": "Living room climate" + (" (fast)" if FAST else "")})["machine"]
machine["initial_state"] = "day_occupied"  # any will do: the machine moves on to the current period
machine["any_state"] = {"x": -150, "y": -400}
machine["states"] = [
    state("away", "Away", -150, -200, 58, heat=True),
    state("morning", "Morning", 1000, -200, 68, heat=True),
    state("day_occupied", "Day: Occupied", 100, 50, 70),
    state("day_vacant", "Day: Vacant", 100, 300, 65),
    state("night_up", "Night: Up", 700, 50, 66),
    state("night_asleep", "Night: Asleep", 850, 300, 62),
]
machine["transitions"] = [
    period_ends("morning", "day_occupied", "morning", "daytime"),
    # Someone still about when night starts: Night: Up, until there's been no motion for a while.
    period_ends("day_occupied", "night_up", "daytime", "night"),
    period_ends("day_vacant", "night_asleep", "daytime", "night"),
    period_ends("night_asleep", "morning", "night", "morning"),
    period_ends("night_up", "morning", "night", "morning"),
    *motion_pair("day", active="day_occupied", idle="day_vacant", delay=30),
    *motion_pair("night", active="night_up", idle="night_asleep", delay=10),
    transition(
        "t_away",
        "*",
        "away",
        "Away",
        [{"trigger": "state", "entity_id": AWAY, "to": "on"}],
        [{"condition": "state", "entity_id": AWAY, "state": "on"}],
    ),
    transition(
        "t_home",
        "away",
        "morning",
        "Home",
        [{"trigger": "state", "entity_id": AWAY, "to": "off"}],
        [{"condition": "state", "entity_id": AWAY, "state": "off"}],
    ),
]
result = ws({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
# Its area is its entity's: the Living Room, if HA has one (onboarding creates it).
if any(a["area_id"] == "living_room" for a in ws({"type": "config/area_registry/list"})):
    ws({"type": "config/entity_registry/update", "entity_id": result["entity_id"], "area_id": "living_room"})
print(machine["id"], result["entity_id"])
