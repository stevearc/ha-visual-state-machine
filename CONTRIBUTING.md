# Contributing

## Development

Requires Docker, Node and Python 3 with `aiohttp`.

```sh
make dev        # build the panel, start HA at http://localhost:8123 (login dev / dev), add the
                # integration on first run, then rebuild the panel on every change
```

The dev Home Assistant (`dev/`) is a throwaway one with fake devices to automate: `input_boolean`s, and two
thermostats (`climate.living_room` heats, `climate.bedroom` cools) driven by `input_number` temperature
sliders.

- **Frontend changes** (`frontend/`): the watcher rebuilds the panel; refresh the browser. The built panel
  (`custom_components/state_machine/www/`) isn't committed.
- **Python changes** (`custom_components/state_machine/`): `make restart` (about 10 s).

| Command | What it does |
| --- | --- |
| `make build` / `make watch` | Build the panel once, or on every change |
| `make up` / `make down` | Start or stop the dev HA |
| `make restart` | Restart the dev HA and wait until it's up |
| `make logs` | Follow the dev HA's log (the integration logs at debug level) |
| `make demo` | Add the sample machines, "Hall light" and "Living room climate" |
| `make typecheck` | Typecheck the frontend |
| `make test` | Build the panel and run the tests (below) |
| `make deploy` | Build, copy to a real HA over SSH (`DEPLOY_HOST=root@<address>`), **replacing the installed version**, and restart it |

Two helpers for looking at the dev HA:

```sh
node scripts/screenshot.mjs /state-machines /tmp/x.png      # screenshot any page, logged in
./scripts/hadev.py ws '{"type": "state_machine/list"}'      # send one websocket command
```

## Tests

`make test` needs the dev HA running. It runs:

- `scripts/smoke_test.py`, which drives machines through the websocket API and services.
- `scripts/ui_test.mjs`, which builds a machine with the mouse in a headless browser.

To run them against a Home Assistant installed from pip instead, as CI does:

```sh
scripts/native_ha.sh start /tmp/native-ha     # port 8124; prints the exports for the next line
HA_URL=http://localhost:8124 HA_AUTH_FILE=/tmp/native-ha/auth.json make test
scripts/native_ha.sh stop /tmp/native-ha
```

`.github/workflows/tests.yml` runs the typecheck and both tests on every push to `master` and every PR.

## Commit messages

Write every commit message, and PR title, in the
[Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) format. Releases are cut from them: a
commit that doesn't follow the format is left out of the version bump and the changelog.

```
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

- **type**, lowercase:
  - `feat`: a new feature for users of the integration or the panel. Makes a minor release.
  - `fix`: a bug fix. Makes a patch release.
  - `perf`: a performance improvement.
  - `docs`, `refactor`, `test`, `ci`, `build`, `chore`, `style`, `revert`: everything else. These don't
    make a release on their own and stay out of the changelog (except `revert`).
- **scope** (optional) names the part changed, e.g. `feat(editor): ...`, `fix(runtime): ...`. Common
  scopes: `runtime`, `entity`, `websocket`, `editor`, `graph`, `list`, `traces`, `demo`, `dev`, `ci`.
- **description**: imperative, lowercase start, no trailing period, under about 72 characters
  ("add lock durations", not "Added lock durations.").
- **body** (optional, after a blank line): what changed and why, wrapped at about 72 characters.
- **breaking changes**: add `!` after the type or scope (`feat(runtime)!: ...`), and a
  `BREAKING CHANGE: <what breaks and how to migrate>` footer. Use them for changes to stored machines,
  the websocket API, services or entity attributes that existing setups would trip over. Before 1.0 a
  breaking change makes a minor release, not a major one.
- One logical change per commit. If a commit does two things that would get different types, split it.

Examples:

```
feat(editor): lock a machine for a set duration

fix(runtime): keep "for" durations counting from before the state was entered

refactor(websocket): share one handler wrapper between commands

feat(websocket)!: return traces newest first

BREAKING CHANGE: state_machine/trace/list now returns the newest run first.
```

## Releases

`.github/workflows/release.yml` runs [release-please](https://github.com/googleapis/release-please), which
keeps a release PR open with the next version (in `manifest.json`) and the changelog. Merging it tags the
release and attaches `state_machine.zip`, the integration with its built panel. Home Assistant's
Marketplace (formerly HACS) installs that zip, so a release without it can't be installed.

`hacs.json` tells the Marketplace that, and the oldest Home Assistant version to install on: the oldest the
integration was tested with. Keep it and the version in `README.md` the same.
