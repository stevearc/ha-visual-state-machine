# Notes for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the dev loop, the tests and the commit format.

- **Every commit message must follow Conventional Commits**, as releases are cut from them:
  `feat(editor): add lock durations` (imperative, lowercase, no period, one logical change per commit). See
  CONTRIBUTING.md for the types, scopes and breaking changes before committing. Keep any trailers the
  harness asks for (e.g. `Co-Authored-By:`) as footers at the end.
- After changing `frontend/`, run `make build`; after changing Python, `make restart`. Then `make test`.
- Never run `make deploy` unless asked: it replaces the integration on a real Home Assistant.
- Keep `README.md` to the description, screenshots and installation. Document behavior in the docstring of
  the module that implements it, and only point to it from here.

## How it works

A custom integration (`custom_components/state_machine/`) runs the machines, and a Lit + TypeScript panel
(`frontend/src/`) edits them over a websocket API. Module docstrings have the details; start with these:

| Where | What |
| --- | --- |
| `validation.py` | The shape of a machine, and its validation. HA's trigger/condition/action configs are stored as the editor sent them; the validated form is only used to run |
| `runtime.py` | `MachineRunner` runs one machine: `_async_attach` (triggers), `_settle` (check on enter), `_held_triggers` ("for" durations), `_after_timers` ("after"), `_async_run_actions` |
| `select.py` | The entity for each machine: owns its runner, restores its state after a restart, and has the turn on/off and lock/unlock services |
| `store.py` | Saves machines in `.storage` and announces changes, which `select.py` listens for |
| `activity.py`, `traces.py` | The activity log (saved) and the traces of action runs (in memory) |
| `websocket.py` | The panel's API. Its client and types are in `frontend/src/api.ts`: change them together |
| `panel.py` | Serves the built panel and registers it in the sidebar |
| `machine-editor.ts`, `graph-view.ts` | The editor page, and the graph in it |

## Things to know

- Only the transitions out of the current state, and those from "any state", have their triggers attached.
- Saving an edit restarts the runner in the same state, without running its actions again unless the state
  has `rerun_on_start`. Moving boxes or renaming the machine doesn't restart it.
- Failed actions and check-on-enter loops are reported in HA's Repairs: see `const.py` for the issue ids and
  `translations/en.json` for the texts.
- HA loads its trigger/condition/action editors only with its own automation editor.
  `load-ha-editors.ts` loads them through HA's panel routes, a frontend internal: check it first if the
  editors stop loading after an HA upgrade.
- HA renames its frontend components between releases, so use plain HTML controls with HA's theme variables
  apart from the few listed in `styles.ts`.
