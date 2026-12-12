#!/usr/bin/env python3
"""Create a sample "Hall light" machine on the dev Home Assistant, to have something to look at.

Motion turns the light on. When motion stops the machine waits: if there's no motion for 30 s it goes to
Off and turns the light off; motion before then goes back to On. Away mode turns it off from any state
and keeps it off.
"""

import json
import subprocess
import sys
from pathlib import Path

HADEV = str(Path(__file__).parent / "hadev.py")


def ws(msg: dict) -> dict:
    return json.loads(subprocess.check_output([HADEV, "ws", json.dumps(msg)]))


def light(on: bool) -> dict:
    return {
        "action": f"input_boolean.turn_{'on' if on else 'off'}",
        "target": {"entity_id": "input_boolean.hall_light"},
    }


def motion(to: str, **extra) -> dict:
    return {"trigger": "state", "entity_id": "input_boolean.hall_motion", "to": to, **extra}


machine = ws({"type": "state_machine/create", "name": sys.argv[1] if len(sys.argv) > 1 else "Hall light"})["machine"]
machine["states"] = [
    {"id": "off", "name": "Off", "x": 0, "y": 0, "actions": [light(False)]},
    {"id": "on", "name": "On", "x": 280, "y": 0, "actions": [light(True)]},
    # The light stays on while waiting; the timeout is the Waiting → Off transition.
    {"id": "waiting", "name": "Waiting", "x": 140, "y": 180, "actions": []},
    {"id": "away", "name": "Away", "x": -220, "y": 180, "actions": [light(False)]},
]
machine["initial_state"] = "off"
machine["any_state"] = {"x": -220, "y": -60}
away_on = {"trigger": "state", "entity_id": "input_boolean.away_mode", "to": "on"}
machine["transitions"] = [
    {"id": "t1", "from": "off", "to": "on", "alias": "", "triggers": [motion("on")],
     "conditions": [{"condition": "state", "entity_id": "input_boolean.away_mode", "state": "off"}]},
    {"id": "t2", "from": "on", "to": "waiting", "alias": "", "triggers": [motion("off")], "conditions": []},
    {"id": "t3", "from": "waiting", "to": "on", "alias": "", "triggers": [motion("on")], "conditions": []},
    {"id": "t4", "from": "waiting", "to": "off", "alias": "", "triggers": [motion("off", **{"for": {"seconds": 30}})], "conditions": []},
    # Also checked on entering any state, so it catches away mode turned on while HA was down.
    {"id": "t5", "from": "*", "to": "away", "alias": "Away mode on", "triggers": [away_on], "check_on_enter": True,
     "conditions": [{"condition": "state", "entity_id": "input_boolean.away_mode", "state": "on"}]},
    {"id": "t6", "from": "away", "to": "off", "alias": "Back home", "triggers": [{"trigger": "state", "entity_id": "input_boolean.away_mode", "to": "off"}], "conditions": []},
    {"id": "t7", "from": "on", "to": "on", "alias": "", "triggers": [{"trigger": "state", "entity_id": "input_button.doorbell"}], "conditions": []},
]
ws({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
print(machine["id"])
