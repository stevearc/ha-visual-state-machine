#!/usr/bin/env python3
"""End-to-end check against the dev Home Assistant (make up onboard first).

Builds a hall-light machine on the dev instance's input_booleans, drives it, and checks the transitions,
any-state transitions, conditions, actions, forced selection, invalid configs, restore across a definition edit, and delete.
"""

from __future__ import annotations

import asyncio
import time
import json
import sys
from pathlib import Path

import aiohttp

sys.path.insert(0, str(Path(__file__).parent))
import hadev  # noqa: E402

WS = hadev.BASE.replace("http", "ws", 1) + "/api/websocket"


class Client:
    def __init__(self, conn):
        self.conn = conn
        self.next_id = 1

    async def call(self, msg: dict, ok: bool = True):
        self.next_id += 1
        await self.conn.send_json({"id": self.next_id, **msg})
        while True:
            res = await self.conn.receive_json()
            if res.get("id") == self.next_id and res["type"] == "result":
                if ok and not res["success"]:
                    raise AssertionError(f"{msg['type']} failed: {res['error']}")
                return res.get("result") if res["success"] else res["error"]

    async def log(self, machine_id: str) -> list[dict]:
        """The machine's activity log as it is now."""
        self.next_id += 1
        sub_id = self.next_id
        await self.conn.send_json({"id": sub_id, "type": "state_machine/activity/subscribe", "machine_id": machine_id})
        while True:
            res = await self.conn.receive_json()
            if res.get("id") == sub_id and res["type"] == "event":
                break
        await self.call({"type": "unsubscribe_events", "subscription": sub_id})
        return res["event"]["entries"]

    async def activity(self, machine_id: str) -> list[dict]:
        """The machine's activity log, through the subscription.

        Also checks that new entries stream: selects Off twice (the machine must already be in Off), which
        must arrive as a new entry and then as an update merging the repeat into it.
        """
        self.next_id += 1
        sub_id = self.next_id
        await self.conn.send_json({"id": sub_id, "type": "state_machine/activity/subscribe", "machine_id": machine_id})
        entries = None
        while entries is None:
            res = await self.conn.receive_json()
            if res.get("id") == sub_id and res["type"] == "event":
                entries = res["event"]["entries"]
        # New entries arrive as events on the same subscription. (The service is called without call(),
        # which would skip over the event while waiting for its own result.)
        for expected in ("added", "updated"):
            self.next_id += 1
            await self.conn.send_json(
                {
                    "id": self.next_id,
                    "type": "call_service",
                    "domain": "select",
                    "service": "select_option",
                    "service_data": {"entity_id": self.entity, "option": "Off"},
                }
            )
            while True:
                res = await asyncio.wait_for(self.conn.receive_json(), 5)
                if res.get("id") == sub_id and res["type"] == "event":
                    event = res["event"]
                    assert expected in event, (expected, event)
                    entry = event["added"][0] if expected == "added" else event["updated"]
                    assert entry["to_name"] == "Off" and entry.get("count", 1) == (2 if expected == "updated" else 1), entry
                    break
        await self.call({"type": "unsubscribe_events", "subscription": sub_id})
        return entries

    async def service(self, domain: str, service: str, **data):
        await self.call({"type": "call_service", "domain": domain, "service": service, "service_data": data})

    async def state(self, entity_id: str) -> dict:
        states = await self.call({"type": "get_states"})
        return next(s for s in states if s["entity_id"] == entity_id)

    async def expect(self, entity_id: str, value: str, timeout: float = 3) -> dict:
        for _ in range(int(timeout / 0.1)):
            s = await self.state(entity_id)
            if s["state"] == value:
                return s
            await asyncio.sleep(0.1)
        raise AssertionError(f"{entity_id} is {s['state']!r}, expected {value!r}")


def check(cond: bool, what: str) -> None:
    if not cond:
        raise AssertionError(what)
    print(f"  ok: {what}")


async def lock_refuses_actions(c: Client, target: str) -> None:
    """While target is locked, actions can't move it: not another machine's, even if a user set off its
    trigger, and not its own, even in a state a user chose."""
    created = await c.call({"type": "state_machine/create", "name": "Smoke test mover"})
    mover, entity = created["machine"], created["entity_id"]

    def choose(entity_id: str, option: str) -> dict:
        return {"action": "select.select_option", "target": {"entity_id": entity_id}, "data": {"option": option}}

    try:
        idle = mover["initial_state"]
        mover["states"][0]["name"] = "Idle"
        mover["states"] += [
            {"id": "move", "name": "Move", "x": 200, "y": 0, "actions": [choose(target, "Off")]},
            {"id": "self", "name": "Self", "x": 400, "y": 0, "actions": [choose(entity, "Idle")]},
        ]
        mover["transitions"] = [
            {"id": "t_move", "from": idle, "to": "move",
             "triggers": [{"trigger": "state", "entity_id": "input_boolean.away_mode", "to": "on"}]},
        ]
        await c.call({"type": "state_machine/update", "machine_id": mover["id"], "machine": mover})
        await c.expect(entity, "Idle")
        before = (await c.state(target))["state"]

        async def refused(state: str) -> None:
            for _ in range(30):
                if any(e["type"] == "actions" and e["state_name"] == state and e["status"] == "error"
                       and "locked" in e["error"] for e in await c.log(mover["id"])):
                    return
                await asyncio.sleep(0.1)
            raise AssertionError(f"{state}'s actions weren't refused")

        await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
        await c.expect(entity, "Move")
        await refused("Move")
        check((await c.state(target))["state"] == before, "another machine's actions are refused")

        await c.service("state_machine", "lock", entity_id=entity)
        await c.service("select", "select_option", entity_id=entity, option="Self")
        await refused("Self")
        check((await c.state(entity))["state"] == "Self", "the machine's own actions are refused")
    finally:
        await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")
        await c.call({"type": "state_machine/delete", "machine_id": mover["id"]})


async def main() -> None:
    async with aiohttp.ClientSession() as session, session.ws_connect(WS) as conn:
        await conn.receive_json()
        await conn.send_json({"type": "auth", "access_token": hadev.token()})
        assert (await conn.receive_json())["type"] == "auth_ok"
        c = Client(conn)
        c.entity = None

        # Machines left by a run that was killed would react to the same helpers.
        for m in (await c.call({"type": "state_machine/list"}))["machines"]:
            if m["name"].startswith("Smoke test"):
                await c.call({"type": "state_machine/delete", "machine_id": m["id"]})

        for name in ("hall_motion", "hall_light", "away_mode"):
            await c.service("input_boolean", "turn_off", entity_id=f"input_boolean.{name}")
        await c.service("counter", "reset", entity_id="counter.actions_run")

        created = await c.call({"type": "state_machine/create", "name": "Smoke test"})
        machine, entity = created["machine"], created["entity_id"]
        c.entity = entity
        check(entity is not None and entity.startswith("select."), f"created {entity}")
        try:
            off = machine["initial_state"]
            machine["states"][0].update(
                name="Off",
                actions=[{"action": "input_boolean.turn_off", "target": {"entity_id": "input_boolean.hall_light"}}],
            )
            machine["states"].append(
                {
                    "id": "on",
                    "name": "On",
                    "x": 200,
                    "y": 0,
                    "actions": [
                        {"action": "input_boolean.turn_on", "target": {"entity_id": "input_boolean.hall_light"}},
                        {"action": "counter.increment", "target": {"entity_id": "counter.actions_run"}},
                    ],
                }
            )
            machine["transitions"] = [
                {
                    "id": "t_on",
                    "from": off,
                    "to": "on",
                    "triggers": [{"trigger": "state", "entity_id": "input_boolean.hall_motion", "to": "on"}],
                    "conditions": [{"condition": "state", "entity_id": "input_boolean.away_mode", "state": "off"}],
                },
                {
                    "id": "t_off",
                    "from": "on",
                    "to": off,
                    "alias": "motion stopped",
                    "triggers": [{"trigger": "state", "entity_id": "input_boolean.hall_motion", "to": "off"}],
                },
            ]
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            s = await c.expect(entity, "Off")
            check(s["attributes"]["options"] == ["Off", "On"], "options are the state names")

            print("transition with condition met")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            s = await c.expect(entity, "On")
            check(s["attributes"]["last_transition"] == "t_on", "last_transition is t_on")
            await c.expect("input_boolean.hall_light", "on")
            await c.expect("counter.actions_run", "1")
            check(True, "On's actions ran")

            print("transition back")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.expect(entity, "Off")
            await c.expect("input_boolean.hall_light", "off")
            check(True, "Off's actions ran")

            print("condition not met")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.5)
            check((await c.state(entity))["state"] == "Off", "stayed Off while away")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")

            print("only the current state's transitions are armed")
            # In Off, motion turning off must do nothing (t_off belongs to On).
            check((await c.state(entity))["state"] == "Off", "still Off")

            print("forced selection")
            await c.service("select", "select_option", entity_id=entity, option="On")
            await c.expect(entity, "On")
            await c.expect("counter.actions_run", "2")
            check(True, "selecting On ran its actions")

            print("editing keeps the current state and doesn't rerun actions")
            machine["name"] = "Smoke test renamed"
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            s = await c.expect(entity, "On")
            check(s["attributes"]["friendly_name"] == "Smoke test renamed", "renamed")
            await asyncio.sleep(0.3)
            check((await c.state("counter.actions_run"))["state"] == "2", "actions not rerun")

            print("states set to rerun their actions on start")
            machine["states"][1]["rerun_on_start"] = True
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.expect("counter.actions_run", "3")
            check(True, "restarting by an edit reran On's actions")
            machine["states"][1]["rerun_on_start"] = False
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("counter", "set_value", entity_id="counter.actions_run", value=2)

            print("saving only the layout or the name doesn't restart it")
            select_done = {"action": "select.select_option", "target": {"entity_id": entity}, "data": {"option": "Done"}}
            extra = [
                {"id": "wait", "name": "Wait", "x": 0, "y": 150, "actions": [{"delay": {"seconds": 30}}]},
                {"id": "timeout", "name": "Timeout", "x": 150, "y": 150,
                 "actions": [{"delay": {"milliseconds": 300}}, select_done]},
                {"id": "done", "name": "Done", "x": 300, "y": 150, "actions": []},
            ]
            machine["states"].extend(extra)
            machine["transitions"].append(
                {"id": "t_done", "from": "done", "to": off,
                 "triggers": [{"trigger": "state", "entity_id": "input_boolean.hall_motion", "to": "on"}]}
            )
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("select", "select_option", entity_id=entity, option="Wait")
            await c.expect(entity, "Wait")
            seen = len(await c.log(machine["id"]))
            machine["states"][-3]["x"] += 50
            machine["any_state"] = {"x": -300, "y": -150}
            machine["name"] = "Smoke test moved"
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await asyncio.sleep(0.3)
            since = (await c.log(machine["id"]))[seen:]
            check(not any(e["type"] in ("start", "actions") for e in since), f"no restart, Wait's delay still running: {since}")
            s = await c.state(entity)
            check(s["state"] == "Wait" and s["attributes"]["friendly_name"] == "Smoke test moved", "still in Wait, renamed")

            print("a state's actions can select another state of their own machine")
            await c.service("select", "select_option", entity_id=entity, option="Timeout")
            s = await c.expect(entity, "Done")
            check(s["attributes"]["previous_state"] == "Timeout", "Timeout's actions moved it to Done")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await c.expect(entity, "Off")
            check(True, "Done's triggers were armed")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")

            machine["states"] = machine["states"][: -len(extra)]
            machine["transitions"] = [t for t in machine["transitions"] if t["id"] != "t_done"]
            machine["name"] = "Smoke test renamed"
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("select", "select_option", entity_id=entity, option="On")
            await c.expect(entity, "On")
            await c.service("counter", "set_value", entity_id="counter.actions_run", value=2)

            print("any-state transitions")
            machine["states"].append(
                {
                    "id": "away",
                    "name": "Away",
                    "actions": [{"action": "counter.increment", "target": {"entity_id": "counter.actions_run"}}],
                }
            )
            machine["transitions"].append(
                {
                    "id": "t_away",
                    "from": "*",
                    "to": "away",
                    "triggers": [{"trigger": "state", "entity_id": "input_boolean.away_mode", "to": "on"}],
                }
            )
            machine["any_state"] = {"x": -200, "y": -100}
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.expect(entity, "On")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
            s = await c.expect(entity, "Away")
            check(s["attributes"]["last_transition"] == "t_away", "fired from On (no transition of On's own)")
            await c.expect("counter.actions_run", "3")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
            await asyncio.sleep(0.5)
            check((await c.state("counter.actions_run"))["state"] == "3", "not fired while already in Away")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")
            await c.service("select", "select_option", entity_id=entity, option="Off")
            await c.expect(entity, "Off")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
            await c.expect(entity, "Away")
            check(True, "fired from Off too")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")

            print("activity log")
            machine["states"].append(
                {"id": "slow", "name": "Slow", "actions": [{"delay": {"seconds": 30}}]}
            )
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("select", "select_option", entity_id=entity, option="Slow")
            await c.expect(entity, "Slow")
            await c.service("select", "select_option", entity_id=entity, option="Away")
            await c.expect(entity, "Away")
            # Blocked twice in a row: in Off while away, motion comes on (and goes off) twice.
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
            await c.service("select", "select_option", entity_id=entity, option="Off")
            await c.expect(entity, "Off")
            for _ in range(2):
                await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
                await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")
            await asyncio.sleep(0.3)
            log = await c.activity(machine["id"])
            types = [e["type"] for e in log]
            check(types[0] == "start" and log[0]["reason"] == "initial", "starts with a start entry")
            check("edited" in [e.get("reason") for e in log], "edits logged as restarts")
            t_on = next(e for e in log if e.get("transition_id") == "t_on")
            check(
                t_on["from_name"] == "Off" and t_on["to_name"] == "On" and t_on["trigger_idx"] == "0"
                and "hall_motion" in t_on["trigger"],
                f"transition logged with its trigger: {t_on['trigger']}",
            )
            check(
                any(e["type"] == "blocked" and e["transition_id"] == "t_on" for e in log),
                "conditions not met logged as blocked",
            )
            check(any(e["type"] == "transition" and e["manual"] for e in log), "manual selection logged")
            last = log[-1]
            check(
                last["type"] == "blocked" and last.get("count") == 2 and last["last_time"] > last["time"],
                "repeats merged into one entry with a count and first/last times",
            )
            check(sum(e["type"] == "blocked" for e in log) == 2, "earlier blocked entry kept separate")
            check(
                not any(e["type"] == "actions" and e["state_name"] == "On" for e in log),
                "instant actions finishing isn't logged",
            )
            check(
                any(e["type"] == "actions" and e["state_name"] == "Slow" and e["status"] == "stopped" for e in log),
                "actions stopped by leaving the state logged",
            )

            print("check-on-enter transitions")
            motion_on = {"condition": "state", "entity_id": "input_boolean.hall_motion", "state": "on"}
            machine["transitions"].append(
                {"id": "t_enter", "from": "slow", "to": "on", "check_on_enter": True, "conditions": [motion_on]}
            )
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("select", "select_option", entity_id=entity, option="Slow")
            await c.expect(entity, "Slow")
            await asyncio.sleep(0.3)
            check((await c.state(entity))["state"] == "Slow", "not taken while its conditions don't hold")
            # Away has no motion transitions, so motion can come on there without moving the machine.
            await c.service("select", "select_option", entity_id=entity, option="Away")
            await c.expect(entity, "Away")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.3)
            count = int((await c.state("counter.actions_run"))["state"])
            await c.service("select", "select_option", entity_id=entity, option="Slow")
            s = await c.expect(entity, "On")
            check(s["attributes"]["last_transition"] == "t_enter", "entering Slow went straight on to On")
            await c.expect("counter.actions_run", str(count + 1))
            check(True, "On's actions ran")
            history = await c.log(machine["id"])
            check(
                history[-1].get("on_enter") and history[-1]["from_name"] == "Slow"
                and history[-2]["to_name"] == "Slow" and history[-2]["manual"],
                "logged: manual → Slow, then Slow → On on entering",
            )
            check(
                not any(e["type"] == "actions" and e["state_name"] == "Slow" for e in history[-2:]),
                "Slow's actions skipped (it was passed through)",
            )

            print("check-on-enter loops")
            machine["transitions"].append(
                {"id": "t_back", "from": "on", "to": "slow", "check_on_enter": True, "conditions": [motion_on]}
            )
            # Saving restarts the machine in On, and the check on (re)entering loops: On → Slow → On.
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.expect(entity, "Slow")
            check(True, "stopped in Slow, before re-entering On")
            issues = (await c.call({"type": "repairs/list_issues"}))["issues"]
            issue_id = f"check_on_enter_loop_{machine['id']}"
            check(any(i["domain"] == "state_machine" and i["issue_id"] == issue_id for i in issues), "Repairs issue raised")
            machine["transitions"] = [t for t in machine["transitions"] if t["id"] != "t_back"]
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.expect(entity, "On")
            check(True, "after the fix, restarting in Slow goes on to On")
            issues = (await c.call({"type": "repairs/list_issues"}))["issues"]
            check(not any(i["issue_id"] == issue_id for i in issues), "Repairs issue cleared by the edit")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.expect(entity, "Off")

            print("\"for\" durations count from before the state was entered")
            held = {"trigger": "state", "entity_id": "input_boolean.hall_motion", "to": "off", "for": {"seconds": 2}}
            machine["transitions"].append({"id": "t_held", "from": "away", "to": off, "triggers": [held]})
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await c.service("select", "select_option", entity_id=entity, option="Away")
            await c.expect(entity, "Away")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(1)
            await c.service("select", "select_option", entity_id=entity, option="Off")
            await c.service("select", "select_option", entity_id=entity, option="Away")
            await c.expect(entity, "Away")
            entered = time.monotonic()
            s = await c.expect(entity, "Off")
            waited = time.monotonic() - entered
            check(s["attributes"]["last_transition"] == "t_held" and 0.5 < waited < 1.8,
                  f"motion off 1 s before entering: fired {waited:.1f} s later, at 2 s off")
            await asyncio.sleep(1)
            entered = time.monotonic()
            await c.service("select", "select_option", entity_id=entity, option="Away")
            await c.expect(entity, "Off")
            last = (await c.log(machine["id"]))[-2:]
            check(
                [e.get("to_name") for e in last] == ["Away", "Off"] and last[-1]["transition_id"] == "t_held"
                and time.monotonic() - entered < 0.5,
                "off for over 2 s already: fired at once",
            )
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await c.service("select", "select_option", entity_id=entity, option="Away")
            await c.expect(entity, "Away")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            entered = time.monotonic()
            await c.expect(entity, "Off")
            waited = time.monotonic() - entered
            check(1.8 < waited < 3, f"motion stopping after entering: HA's own trigger, {waited:.1f} s later")
            await asyncio.sleep(1)  # time for a second firing, if there were one
            history = [e for e in await c.log(machine["id"]) if e["type"] in ("transition", "blocked")]
            since = max(i for i, e in enumerate(history) if e.get("manual") and e["to_name"] == "Away")
            check([e.get("transition_id") for e in history[since + 1 :]] == ["t_held"], "fired once")
            machine["transitions"] = [t for t in machine["transitions"] if t["id"] != "t_held"]
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})

            print("turned off")
            await c.service("select", "select_option", entity_id=entity, option="Off")
            await c.expect(entity, "Off")
            await c.service("state_machine", "turn_off", entity_id=entity)
            s = await c.state(entity)
            check(s["attributes"]["enabled"] is False and s["state"] == "Off", "off, still showing its state")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.5)
            check((await c.state(entity))["state"] == "Off", "triggers don't fire")
            err = await c.call({"type": "call_service", "domain": "select", "service": "select_option",
                                "service_data": {"entity_id": entity, "option": "On"}}, ok=False)
            check("turned off" in err["message"], f"choosing a state is refused: {err['message']}")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.service("state_machine", "turn_on", entity_id=entity)
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await c.expect(entity, "On")
            check((await c.state(entity))["attributes"]["enabled"] is True, "back on, transitions fire again")

            print("locked")
            count = int((await c.state("counter.actions_run"))["state"])
            await c.service("state_machine", "lock", entity_id=entity)
            s = await c.state(entity)
            check(s["attributes"]["locked"] is True and s["attributes"]["locked_until"] is None, "locked until unlocked")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.5)
            check((await c.state(entity))["state"] == "On", "triggers don't fire")
            await c.service("select", "select_option", entity_id=entity, option="Off")
            s = await c.expect(entity, "Off")
            check(s["attributes"]["locked"] is True, "a user can choose a state, and it stays locked")
            await c.expect("input_boolean.hall_light", "off")
            check(True, "the chosen state's actions ran")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.5)
            check((await c.state(entity))["state"] == "Off", "the chosen state's triggers don't fire")
            await c.service("select", "select_option", entity_id=entity, option="Slow")
            await asyncio.sleep(0.3)
            check((await c.state(entity))["state"] == "Slow", "check-on-enter transitions aren't followed")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.service("select", "select_option", entity_id=entity, option="On")
            await c.expect(entity, "On")
            await c.expect("counter.actions_run", str(count + 1))
            count += 1
            await lock_refuses_actions(c, entity)
            await c.service("state_machine", "unlock", entity_id=entity)
            check((await c.state(entity))["state"] == "On", "unlocked: stays (t_off isn't checked on entering)")
            check(int((await c.state("counter.actions_run"))["state"]) == count, "unlocking doesn't rerun actions")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.expect(entity, "Off")
            check(True, "transitions fire again")

            print("unlocking catches up through check-on-enter transitions")
            await c.service("select", "select_option", entity_id=entity, option="Slow")
            await c.expect(entity, "Slow")
            await c.service("state_machine", "lock", entity_id=entity)
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.3)
            check((await c.state(entity))["state"] == "Slow", "locked in Slow while motion came on")
            await c.service("state_machine", "unlock", entity_id=entity)
            s = await c.expect(entity, "On")
            check(s["attributes"]["last_transition"] == "t_enter", "unlocked: Slow → On, checked on entering")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")
            await c.expect(entity, "Off")

            print("lock for a duration")
            await c.service("state_machine", "lock", entity_id=entity, duration={"seconds": 1})
            s = await c.state(entity)
            check(s["attributes"]["locked"] and s["attributes"]["locked_until"], f"locked until {s['attributes']['locked_until']}")
            for _ in range(30):
                if not (await c.state(entity))["attributes"]["locked"]:
                    break
                await asyncio.sleep(0.1)
            check(not (await c.state(entity))["attributes"]["locked"], "unlocked when it expired")
            last = (await c.log(machine["id"]))[-1]
            check(last["type"] == "status" and last["status"] == "unlocked" and last["reason"] == "expired",
                  "logged as expired")

            print("locked while off stays locked when turned on")
            await c.service("state_machine", "turn_off", entity_id=entity)
            await c.service("state_machine", "lock", entity_id=entity)
            await c.service("state_machine", "turn_on", entity_id=entity)
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.hall_motion")
            await asyncio.sleep(0.3)
            s = await c.state(entity)
            check(s["state"] == "Off" and s["attributes"]["locked"], "on, locked, didn't move")
            await c.service("state_machine", "unlock", entity_id=entity)
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.hall_motion")

            print("traces of state actions")
            count = {"action": "counter.increment", "target": {"entity_id": "counter.actions_run"}}
            machine["states"].append({"id": "broken", "name": "Broken", "actions": [
                count, {"delay": {"milliseconds": 10}}, {"alias": "Doesn't exist", "action": "state_machine_test.missing"}, count]})
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            await c.service("select", "select_option", entity_id=entity, option="Broken")
            await c.expect(entity, "Broken")
            for _ in range(30):
                last = (await c.log(machine["id"]))[-1]
                if last["type"] == "actions":
                    break
                await asyncio.sleep(0.1)
            check(last["status"] == "error" and last.get("run_id"), f"logged the error with its run: {last['error']}")
            listed = (await c.call({"type": "state_machine/trace/list", "machine_id": machine["id"], "state_id": "broken"}))["traces"]
            check(listed and listed[0]["run_id"] == last["run_id"] and listed[0]["state_name"] == "Broken",
                  "listed for the state, newest first")
            trace = await c.call({"type": "state_machine/trace/get", "machine_id": machine["id"], "run_id": last["run_id"]})
            steps = trace["trace"]
            check(list(steps) == ["trigger", "action/0", "action/1", "action/2"],
                  f"steps recorded: {list(steps)}")
            check("error" in steps["action/2"][0] and "error" not in steps["action/0"][0],
                  f"the failing step has the error: {steps['action/2'][0]['error']}")
            check(trace["error"] and trace["config"]["actions"][2]["alias"] == "Doesn't exist",
                  "the run's error, and the actions it ran")
            check(trace["config"]["actions"][1]["delay"] == {"milliseconds": 10}, "the actions as written")

            print("failed actions are reported in Repairs")
            actions_issue = f"actions_failed_{machine['id']}"

            async def issue() -> dict | None:
                issues = (await c.call({"type": "repairs/list_issues"}))["issues"]
                return next((i for i in issues if i["issue_id"] == actions_issue), None)

            async def run_broken() -> None:
                await c.service("select", "select_option", entity_id=entity, option="Off")
                await c.service("select", "select_option", entity_id=entity, option="Broken")
                await asyncio.sleep(0.3)

            found = await issue()
            check(found is not None and found["severity"] == "error", "raised")
            p = found["translation_placeholders"]
            check(p["state"] == "Broken" and p["step"] == 'step 3 ("Doesn\'t exist")' and "missing" in p["error"],
                  f"says where: {p['state']}, {p['step']}: {p['error']}")
            broken = next(s for s in machine["states"] if s["id"] == "broken")
            broken["actions"] = [{"if": [{"condition": "state", "entity_id": "input_boolean.away_mode", "state": "on"}],
                                  "then": [{"action": "state_machine_test.missing"}]}]
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})
            check(await issue() is None, "an edit clears it")
            await c.service("input_boolean", "turn_on", entity_id="input_boolean.away_mode")
            await run_broken()
            found = await issue()
            check(found and found["translation_placeholders"]["step"] == 'step 1 ("state_machine_test.missing")',
                  f"a nested step: {found and found['translation_placeholders']['step']}")
            await c.service("input_boolean", "turn_off", entity_id="input_boolean.away_mode")
            await run_broken()
            check(await issue() is None, "the state's next clean run clears it")

            await c.service("select", "select_option", entity_id=entity, option="Off")
            machine["states"] = [s for s in machine["states"] if s["id"] != "broken"]
            await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": machine})

            print("transitions after a time in the state")
            made = await c.call({"type": "state_machine/create", "name": "Smoke test timed"})
            timed, te = made["machine"], made["entity_id"]
            try:
                idle = timed["initial_state"]
                timed["states"].append({"id": "wait", "name": "Wait", "actions": []})
                timed["states"].append({"id": "done", "name": "Done", "actions": []})
                after = {"id": "t_after", "from": "wait", "to": idle, "after": {"seconds": 2}}
                timed["transitions"] = [after]

                async def save() -> None:
                    await c.call({"type": "state_machine/update", "machine_id": timed["id"], "machine": timed})

                async def go(option: str) -> None:
                    await c.service("select", "select_option", entity_id=te, option=option)

                async def now_in() -> str:
                    return (await c.state(te))["state"]

                await save()
                await go("Wait")
                await asyncio.sleep(1.3)
                check(await now_in() == "Wait", "waits")
                await go("Wait")
                await asyncio.sleep(1.3)
                check(await now_in() == "Wait", "entering the state again starts the time over")
                s = await c.expect(te, "Idle")
                check(s["attributes"]["last_transition"] == "t_after", "fired")
                entry = (await c.log(timed["id"]))[-1]
                check(entry["trigger"] == "being in Wait for 2 s" and not entry["manual"], f"logged: {entry['trigger']}")

                await go("Wait")
                await go("Done")
                await asyncio.sleep(2.3)
                check(await now_in() == "Done", "leaving the state cancels it")

                await go("Wait")
                entered = (await c.state(te))["attributes"]["entered_at"]
                await asyncio.sleep(1.2)
                after["alias"] = "timeout"
                await save()
                check((await c.state(te))["attributes"]["entered_at"] == entered, "an edit keeps when it was entered")
                await c.expect(te, "Idle", timeout=1.4)
                check(True, "and goes on counting from then")

                await go("Wait")
                await c.service("state_machine", "lock", entity_id=te)
                await asyncio.sleep(2.3)
                check(await now_in() == "Wait", "doesn't fire while locked")
                await c.service("state_machine", "unlock", entity_id=te)
                await c.expect(te, "Idle", timeout=1)
                check(True, "fires at once on unlocking when the time is up")

                await go("Wait")
                await c.service("state_machine", "turn_off", entity_id=te)
                await asyncio.sleep(2.3)
                check(await now_in() == "Wait", "doesn't fire while turned off")
                await c.service("state_machine", "turn_on", entity_id=te)
                await c.expect(te, "Idle", timeout=1)
                check(True, "fires at once on turning on when the time is up")

                after["after"] = "00:00:01"
                after["conditions"] = [{"condition": "state", "entity_id": "input_boolean.away_mode", "state": "on"}]
                await save()
                await go("Wait")
                await asyncio.sleep(1.4)
                entry = (await c.log(timed["id"]))[-1]
                check(await now_in() == "Wait" and entry["type"] == "blocked", "stays if the conditions don't hold")

                # Both overdue on unlocking: the one that would have fired first is taken, whatever the order.
                await go("Idle")
                timed["transitions"] = [
                    {"id": "long", "from": "*", "to": "done", "after": 1.5},
                    {"id": "short", "from": "wait", "to": idle, "after": {"seconds": 1}},
                ]
                await save()
                await go("Wait")
                await c.service("state_machine", "lock", entity_id=te)
                await asyncio.sleep(1.8)
                await c.service("state_machine", "unlock", entity_id=te)
                s = await c.expect(te, "Idle", timeout=1)
                check(s["attributes"]["last_transition"] == "short", "the shortest of several overdue ones is taken")
                s = await c.expect(te, "Done")
                check(s["attributes"]["last_transition"] == "long", "any state: counts from entering each state")

                for bad in (0, {"minutes": -1}, "soon", {"fortnights": 1}):
                    timed["transitions"][0]["after"] = bad
                    err = await c.call({"type": "state_machine/update", "machine_id": timed["id"], "machine": timed}, ok=False)
                    check(isinstance(err, dict) and err.get("code") == "invalid", f"refused: {bad!r}")
            finally:
                await c.call({"type": "state_machine/delete", "machine_id": timed["id"]})

            print("occupancy cleared for a while before unlocking")
            made = await c.call({"type": "state_machine/create", "name": "Smoke test occupancy"})
            occ, oe = made["machine"], made["entity_id"]
            hall, living = "input_boolean.hall_motion", "input_boolean.living_room_motion"
            sensors = ["binary_sensor.hall_occupancy", "binary_sensor.living_room_occupancy"]
            try:
                occ["states"][0]["name"] = "Occupied"
                occ["states"].append({"id": "vacant", "name": "Vacant", "actions": []})

                async def locked_with(behavior: str, entity_ids: list[str]) -> None:
                    """Both occupied, then locked in Occupied, with "cleared for 2 s" leading out of it."""
                    for e in (hall, living):
                        await c.service("input_boolean", "turn_on", entity_id=e)
                    cleared = {
                        "trigger": "occupancy.cleared",
                        "target": {"entity_id": entity_ids},
                        "options": {"behavior": behavior, "for": {"seconds": 2}},
                    }
                    occ["transitions"] = [
                        {"id": "t", "from": occ["initial_state"], "to": "vacant", "triggers": [cleared]}
                    ]
                    await c.call({"type": "state_machine/update", "machine_id": occ["id"], "machine": occ})
                    await c.service("select", "select_option", entity_id=oe, option="Occupied")
                    await c.service("state_machine", "lock", entity_id=oe)

                async def clear(e: str) -> None:
                    await c.service("input_boolean", "turn_off", entity_id=e)

                async def unlock() -> None:
                    await c.service("state_machine", "unlock", entity_id=oe)

                async def occ_state() -> str:
                    return (await c.state(oe))["state"]

                await locked_with("each", sensors[:1])
                await clear(hall)
                await asyncio.sleep(2.4)
                check(await occ_state() == "Occupied", "stays while locked")
                await unlock()
                await c.expect(oe, "Vacant", timeout=1)
                check(True, "clear for long enough: fires on unlocking")

                await locked_with("each", sensors[:1])
                await clear(hall)
                await asyncio.sleep(1)
                await unlock()
                await asyncio.sleep(0.5)
                check(await occ_state() == "Occupied", "not clear for long enough yet: waits")
                await c.expect(oe, "Vacant", timeout=1)
                check(True, "for what's left of the time")

                await locked_with("each", sensors[:1])
                await clear(hall)
                await asyncio.sleep(1)
                await unlock()
                await c.service("input_boolean", "turn_on", entity_id=hall)
                await asyncio.sleep(1.5)
                check(await occ_state() == "Occupied", "occupied again meanwhile: doesn't fire")

                await locked_with("all", sensors)
                await clear(hall)
                await asyncio.sleep(2.4)
                await unlock()
                await asyncio.sleep(0.5)
                check(await occ_state() == "Occupied", "all: waits for the other sensor")
                await clear(living)
                await c.expect(oe, "Vacant", timeout=3)
                check(True, "all: fires once both have been clear")

                await locked_with("all", sensors)
                await clear(hall)
                await asyncio.sleep(1.2)
                await clear(living)
                await asyncio.sleep(1.2)
                await unlock()
                await asyncio.sleep(0.3)
                check(await occ_state() == "Occupied", "all: counts from the last one to clear")
                await c.expect(oe, "Vacant", timeout=1)
                check(True, "all: then fires")

                await locked_with("first", sensors)
                await clear(hall)
                await asyncio.sleep(2.4)
                await unlock()
                await c.expect(oe, "Vacant", timeout=1)
                check(True, "first: one is enough")

                print("other triggers with a duration, held before unlocking")

                async def door(on: bool) -> None:
                    await c.service("input_boolean", "turn_on" if on else "turn_off", entity_id="input_boolean.front_door")

                async def power(watts: int) -> None:
                    await c.service("input_number", "set_value", entity_id="input_number.washer_power", value=watts)

                async def lock_with(trigger: dict) -> None:
                    occ["transitions"] = [
                        {"id": "t", "from": occ["initial_state"], "to": "vacant", "triggers": [trigger]}
                    ]
                    await c.call({"type": "state_machine/update", "machine_id": occ["id"], "machine": occ})
                    await c.service("select", "select_option", entity_id=oe, option="Occupied")
                    await c.service("state_machine", "lock", entity_id=oe)

                two = {"seconds": 2}
                await door(True)
                await lock_with({"trigger": "door.closed", "target": {"entity_id": "binary_sensor.front_door"},
                                 "options": {"behavior": "each", "for": two}})
                await door(False)
                await asyncio.sleep(2.4)
                await unlock()
                await c.expect(oe, "Vacant", timeout=1)
                check(True, "door closed: fires on unlocking")

                for name, trigger in (
                    ("numeric state", {"trigger": "numeric_state", "entity_id": "sensor.washer_power", "below": 5, "for": two}),
                    ("power crossed threshold", {
                        "trigger": "power.crossed_threshold",
                        "target": {"entity_id": "sensor.washer_power"},
                        "options": {"behavior": "each", "for": two,
                                    "threshold": {"type": "below", "value": {"number": 5, "unit_of_measurement": "W"}}},
                    }),
                ):
                    await power(500)
                    await lock_with(trigger)
                    await power(1)
                    await asyncio.sleep(2.4)
                    await unlock()
                    await c.expect(oe, "Vacant", timeout=1)
                    check(True, f"{name}: fires on unlocking")

                    await power(500)
                    await lock_with(trigger)
                    await power(1)
                    await asyncio.sleep(1.5)
                    await power(2)  # still below: only the last reading's time is known
                    await unlock()
                    await asyncio.sleep(1)
                    await power(3)
                    check(await occ_state() == "Occupied", f"{name}: counts from the last reading")
                    await c.expect(oe, "Vacant", timeout=1.5)
                    check(True, f"{name}: readings that stay below don't start it over")

                    await power(500)
                    await lock_with(trigger)
                    await power(1)
                    await asyncio.sleep(1)
                    await unlock()
                    await power(500)
                    await asyncio.sleep(0.3)
                    await power(1)
                    await asyncio.sleep(1.2)
                    check(await occ_state() == "Occupied", f"{name}: going above cancels it")
                    await c.expect(oe, "Vacant", timeout=2)
                    check(True, f"{name}: and HA's trigger takes over")
            finally:
                await c.call({"type": "state_machine/delete", "machine_id": occ["id"]})
                for e in (hall, living):
                    await c.service("input_boolean", "turn_off", entity_id=e)

            print("export, import and duplicate")
            saved = (await c.call({"type": "state_machine/get", "machine_id": machine["id"]}))["machine"]
            definition = {k: v for k, v in saved.items() if k != "id"}
            copies = []
            for fmt in ("yaml", "json"):
                text = (await c.call({"type": "state_machine/export", "machine_id": machine["id"], "format": fmt}))["text"]
                check("id: " + machine["id"] not in text and machine["id"] not in text, f"{fmt}: exported without its id")
                imported = await c.call({"type": "state_machine/import", "text": text})
                copies.append(imported["machine"]["id"])
                got = {k: v for k, v in imported["machine"].items() if k != "id"}
                check(got == definition and imported["machine"]["id"] != machine["id"],
                      f"{fmt}: imported as a new machine with the same definition")
                check(imported["entity_id"] and imported["entity_id"] != entity, f"{fmt}: its own entity, {imported['entity_id']}")
            dup = await c.call({"type": "state_machine/duplicate", "machine_id": machine["id"]})
            copies.append(dup["machine"]["id"])
            check(dup["machine"]["name"] == saved["name"] + " (copy)", f"duplicated as {dup['machine']['name']!r}")
            await c.expect(dup["entity_id"], saved["states"][0]["name"] if saved["initial_state"] == saved["states"][0]["id"] else
                           next(s["name"] for s in saved["states"] if s["id"] == saved["initial_state"]))
            check(True, "the copy runs, from its initial state")
            for text, why in (("a: [1", "Not valid YAML"), ("- 1\n- 2", "Not a state machine"),
                              ("states: []", "needs a name"),
                              ("name: x\ninitial_state: nope\nstates: []\ntransitions: []", "")):
                err = await c.call({"type": "state_machine/import", "text": text}, ok=False)
                check(err["code"] == "invalid" and why in err["message"], f"refused: {err['message'][:70]}")
            for copy in copies:
                await c.call({"type": "state_machine/delete", "machine_id": copy})

            print("invalid configs are rejected")
            bad = json.loads(json.dumps(machine))
            bad["transitions"][-1]["to"] = "*"
            err = await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": bad}, ok=False)
            check(err["code"] == "invalid", f"transition to any state: {err['message']}")
            bad = json.loads(json.dumps(machine))
            bad["transitions"][0]["triggers"] = [{"trigger": "not_a_trigger"}]
            err = await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": bad}, ok=False)
            check(err["code"] == "invalid", f"bad trigger: {err['message'][:80]}")
            bad = json.loads(json.dumps(machine))
            bad["states"][1]["name"] = "Off"
            err = await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": bad}, ok=False)
            check("same" in err["message"] or "named" in err["message"], f"duplicate name: {err['message']}")
            bad = json.loads(json.dumps(machine))
            bad["states"][1]["name"] = "  "
            err = await c.call({"type": "state_machine/update", "machine_id": machine["id"], "machine": bad}, ok=False)
            check("blank" in err["message"], f"blank name: {err['message']}")

            print("clearing the activity reaches subscribers")
            c.next_id += 1
            sub_id = c.next_id
            await conn.send_json({"id": sub_id, "type": "state_machine/activity/subscribe", "machine_id": machine["id"]})

            async def next_event() -> dict:
                while True:
                    res = await asyncio.wait_for(conn.receive_json(), 5)
                    if res.get("id") == sub_id and res["type"] == "event":
                        return res["event"]

            events = [await next_event()]  # the log so far
            # Not through call(), which would skip over the event while waiting for its own result.
            c.next_id += 1
            await conn.send_json({"id": c.next_id, "type": "state_machine/activity/clear", "machine_id": machine["id"]})
            events.append(await next_event())
            check(events[0]["entries"] and events[1] == {"entries": []}, "a subscriber is sent the emptied log")
            await c.call({"type": "unsubscribe_events", "subscription": sub_id})

            listed = await c.call({"type": "state_machine/list"})
            check(any(m["id"] == machine["id"] for m in listed["machines"]), "listed")
        finally:
            await c.call({"type": "state_machine/delete", "machine_id": machine["id"]})
        await asyncio.sleep(0.3)
        states = await c.call({"type": "get_states"})
        check(not any(s["entity_id"] == entity for s in states), "deleted machine's entity is gone")
        check(await c.log(machine["id"]) == [], "deleted machine's activity is gone")
        print("PASS")


if __name__ == "__main__":
    asyncio.run(main())
