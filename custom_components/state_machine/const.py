"""Constants for the state machine integration."""

DOMAIN = "state_machine"

PANEL_URL_PATH = "state-machines"
PANEL_ELEMENT = "state-machine-panel"
PANEL_TITLE = "State Machines"
PANEL_ICON = "mdi:state-machine"
PANEL_JS_URL = "/state_machine_static/panel.js"

STORAGE_KEY = "state_machine.machines"
STORAGE_VERSION = 1

# Dispatcher signal sent with (change, machine) when a machine is created, updated or deleted.
SIGNAL_MACHINE_CHANGED = "state_machine_changed"
CHANGE_CREATED = "created"
CHANGE_UPDATED = "updated"
CHANGE_DELETED = "deleted"


def loop_issue_id(machine_id: str) -> str:
    """The Repairs issue raised when a machine's check-on-enter transitions loop."""
    return f"check_on_enter_loop_{machine_id}"


def actions_issue_id(machine_id: str) -> str:
    """The Repairs issue raised when a state's actions fail."""
    return f"actions_failed_{machine_id}"


def issue_ids(machine_id: str) -> list[str]:
    """All the Repairs issues a machine can raise, to clear them after an edit or when it's deleted."""
    return [loop_issue_id(machine_id), actions_issue_id(machine_id)]
