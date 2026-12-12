#!/usr/bin/env python3
"""Helpers for the local dev Home Assistant (dev/docker-compose.yml).

  hadev.py onboard        create the dev user and add the integration (once, after first start)
  hadev.py token          print a fresh access token
  hadev.py ws '<json>'    send one websocket command and print the result
  hadev.py wait [SECS]    wait until HA answers (default 120 s)

The dev login is dev / dev. Auth state is kept in dev/.auth.json.

HA_URL and HA_AUTH_FILE point these (and the tests, which use them) at another HA, such as the one
scripts/native_ha.sh runs for CI.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

BASE = os.environ.get("HA_URL", "http://localhost:8123").rstrip("/")
CLIENT_ID = f"{BASE}/"
AUTH_FILE = Path(os.environ.get("HA_AUTH_FILE") or Path(__file__).resolve().parent.parent / "dev" / ".auth.json")
USER = PASSWORD = "dev"


def request(method: str, path: str, body=None, token: str | None = None, form: bool = False) -> Any:
    headers = {}
    data = None
    if body is not None:
        if form:
            data = urllib.parse.urlencode(body).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=60) as resp:
        text = resp.read().decode()
        return json.loads(text) if text else None


def wait(timeout: float = 120) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            request("GET", "/manifest.json")
            return
        except (urllib.error.URLError, ConnectionError, OSError):
            time.sleep(1)
    sys.exit("Home Assistant did not come up")


def token() -> str:
    if not AUTH_FILE.exists():
        sys.exit(
            f"{AUTH_FILE} is missing, but the dev HA is already onboarded. "
            "Reset it with `make down && sudo rm -rf dev/config/.storage`, then `make dev`."
        )
    auth = json.loads(AUTH_FILE.read_text())
    res = request(
        "POST",
        "/auth/token",
        {"grant_type": "refresh_token", "refresh_token": auth["refresh_token"], "client_id": CLIENT_ID},
        form=True,
    )
    return res["access_token"]


def onboard() -> None:
    wait()
    try:
        status = request("GET", "/api/onboarding")
    except urllib.error.HTTPError as err:
        if err.code != 404:
            raise
        status = []  # HA removes the onboarding API once onboarding is done
    if not any(s["step"] == "user" and not s["done"] for s in status):
        print("Already onboarded")
    else:
        res = request(
            "POST",
            "/api/onboarding/users",
            {"client_id": CLIENT_ID, "name": "Dev", "username": USER, "password": PASSWORD, "language": "en"},
        )
        tokens = request(
            "POST",
            "/auth/token",
            {"grant_type": "authorization_code", "code": res["auth_code"], "client_id": CLIENT_ID},
            form=True,
        )
        AUTH_FILE.write_text(json.dumps({"refresh_token": tokens["refresh_token"]}))
        access = tokens["access_token"]
        request("POST", "/api/onboarding/core_config", {}, token=access)
        request("POST", "/api/onboarding/analytics", {}, token=access)
        request("POST", "/api/onboarding/integration", {"client_id": CLIENT_ID, "redirect_uri": CLIENT_ID}, token=access)
        print(f"Onboarded: log in at {BASE} as {USER} / {PASSWORD}")

    access = token()
    entries = request("GET", "/api/config/config_entries/entry?domain=state_machine", token=access)
    if entries:
        print("Integration already added")
        return
    flow = request("POST", "/api/config/config_entries/flow", {"handler": "state_machine"}, token=access)
    if flow.get("type") == "form":
        flow = request("POST", f"/api/config/config_entries/flow/{flow['flow_id']}", {}, token=access)
    print(f"Integration: {flow.get('type')} {flow.get('title', flow.get('reason', ''))}")


async def ws(msg: dict) -> None:
    import aiohttp

    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(BASE.replace("http", "ws") + "/api/websocket") as conn:
            await conn.receive_json()
            await conn.send_json({"type": "auth", "access_token": token()})
            auth = await conn.receive_json()
            if auth["type"] != "auth_ok":
                sys.exit(f"auth failed: {auth}")
            await conn.send_json({"id": 1, **msg})
            while True:
                res = await conn.receive_json()
                if res.get("id") == 1 and res["type"] == "result":
                    print(json.dumps(res.get("result") if res["success"] else res["error"], indent=2))
                    sys.exit(0 if res["success"] else 1)


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "onboard":
        onboard()
    elif cmd == "token":
        print(token())
    elif cmd == "wait":
        wait(float(sys.argv[2]) if len(sys.argv) > 2 else 120)
    elif cmd == "ws":
        asyncio.run(ws(json.loads(sys.argv[2])))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
