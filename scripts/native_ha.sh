#!/usr/bin/env bash
# Runs a throwaway Home Assistant from pip, without Docker, for CI (which pins its version here) or to try CI
# locally next to the dev HA. Uses dev/config/configuration.yaml and this repo's integration.
#
#   scripts/native_ha.sh start DIR   install HA into DIR/venv if needed, start it, wait, onboard
#   scripts/native_ha.sh stop DIR    stop it
#
# Then point the tests at it, as the output says: HA_URL=... HA_AUTH_FILE=... make test
#
# HA_VERSION picks the version (default below), HA_PORT the port (default 8124, beside the dev HA's 8123).
# Python 3.14 comes from `uv` if it's installed, else python3.14.
set -euo pipefail

HA_VERSION="${HA_VERSION:-2026.12.2}"
HA_PORT="${HA_PORT:-8124}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

cmd="${1:-}"
dir="${2:-}"
[[ -n "$cmd" && -n "$dir" ]] || { sed -n '2,12p' "$0"; exit 2; }
mkdir -p "$dir"
dir="$(cd "$dir" && pwd)"

case "$cmd" in
start)
  venv="$dir/venv"
  if ! "$venv/bin/hass" --version 2>/dev/null | grep -qx "$HA_VERSION"; then
    echo "Installing Home Assistant $HA_VERSION into $venv"
    if command -v uv >/dev/null; then
      # uv's own Python, not the system's: it has the headers that some of HA's requirements (installed
      # at its first start) compile against, which Ubuntu only ships in python3-dev.
      UV_PYTHON_PREFERENCE=only-managed uv venv --quiet --allow-existing --python 3.14 "$venv"
      uv pip install --quiet --python "$venv/bin/python" "homeassistant==$HA_VERSION"
    else
      python3.14 -m venv "$venv"
      "$venv/bin/pip" install --quiet "homeassistant==$HA_VERSION"
    fi
  fi

  config="$dir/config"
  mkdir -p "$config/custom_components"
  {
    cat "$ROOT/dev/config/configuration.yaml"
    [[ "$HA_PORT" == 8123 ]] || printf '\nhttp:\n  server_port: %s\n' "$HA_PORT"
  } >"$config/configuration.yaml"
  ln -sfn "$ROOT/custom_components/state_machine" "$config/custom_components/state_machine"

  export HA_URL="http://localhost:$HA_PORT" HA_AUTH_FILE="$dir/auth.json"
  if [[ -f "$dir/hass.pid" ]] && kill -0 "$(cat "$dir/hass.pid")" 2>/dev/null; then
    echo "Already running (pid $(cat "$dir/hass.pid"))"
  else
    # TZ as the dev HA's container has it: some tests read local times.
    TZ=America/New_York nohup "$venv/bin/hass" -c "$config" >"$dir/hass.log" 2>&1 &
    echo $! >"$dir/hass.pid"
    echo "Started Home Assistant (pid $!), log in $dir/hass.log"
  fi
  # The first start installs the default integrations' requirements, which takes a while.
  "$venv/bin/python" "$ROOT/scripts/hadev.py" wait 600 || { tail -50 "$dir/hass.log"; exit 1; }
  "$venv/bin/python" "$ROOT/scripts/hadev.py" onboard
  if [[ "$HA_PORT" != 8123 ]]; then
    # HA takes YAML HTTP settings as a pending change that its UI asks to confirm (and reverts if not):
    # confirm it here, so that dialog doesn't get in the tests' way.
    "$venv/bin/python" "$ROOT/scripts/hadev.py" ws '{"type": "http/config/promote"}' >/dev/null || true
  fi
  echo
  echo "export HA_URL=$HA_URL HA_AUTH_FILE=$HA_AUTH_FILE PYTHON=$venv/bin/python"
  ;;
stop)
  if [[ -f "$dir/hass.pid" ]]; then
    pid="$(cat "$dir/hass.pid")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    rm -f "$dir/hass.pid"
  fi
  ;;
*)
  sed -n '2,12p' "$0"
  exit 2
  ;;
esac
