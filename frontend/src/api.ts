import type { HomeAssistant } from "./ha-types";

export interface StateDef {
  id: string;
  name: string;
  actions: unknown[];
  /** Also run the actions when the machine starts up in this state (restart or edit). */
  rerun_on_start?: boolean;
  x: number;
  y: number;
}

/** Seconds, "HH:MM:SS", or an amount of each unit, as HA takes them. */
export type Duration = number | string | Record<string, number>;

export interface TransitionDef {
  id: string;
  from: string;
  to: string;
  alias: string;
  triggers: Record<string, any>[];
  /** Besides the triggers: fires after this long in the state. */
  after?: Duration | null;
  conditions: Record<string, any>[];
  /** Also take it on entering the "from" state, if the conditions hold. */
  check_on_enter?: boolean;
}

export interface Machine {
  id: string;
  name: string;
  initial_state: string | null;
  states: StateDef[];
  transitions: TransitionDef[];
  /** Where the "any state" node is drawn. */
  any_state?: { x: number; y: number };
}

/** A transition `from` this is watched in every state except its target. */
export const ANY_STATE = "*";
export const ANY_STATE_NAME = "Any state";

export function stateName(machine: Machine, id: string): string | undefined {
  if (id === ANY_STATE) return ANY_STATE_NAME;
  return machine.states.find((s) => s.id === id)?.name;
}

/** The panel's URL, and the editor's for a machine. */
export const PANEL_PATH = "/state-machines";
export const editPath = (machineId: string) => `${PANEL_PATH}/edit/${machineId}`;

export interface MachineSummary {
  id: string;
  name: string;
  entity_id: string | null;
  states: number;
  transitions: number;
}

export interface MachineResult {
  machine: Machine;
  entity_id: string | null;
}

/** The code of the error HA's connection rejects commands with when it's down or drops. */
const ERR_CONNECTION_LOST = 3;

/**
 * Sends a command that only reads, again after reconnecting if the connection is lost. HA closes the
 * connection while its tab is hidden for a while, and on coming back the panel loads before it's up again.
 */
async function read<T>(hass: HomeAssistant, msg: Record<string, unknown>): Promise<T> {
  for (;;) {
    try {
      return await hass.callWS<T>(msg);
    } catch (err) {
      if ((err as { error?: { code?: unknown } })?.error?.code !== ERR_CONNECTION_LOST) throw err;
      await reconnected(hass, err);
    }
  }
}

/** Resolves once connected; rejects with `err` if HA gives up reconnecting. */
function reconnected({ connection }: HomeAssistant, err: unknown): Promise<void> {
  if (connection.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const stop = () => {
      connection.removeEventListener("ready", onReady);
      connection.removeEventListener("reconnect-error", onError);
    };
    const onReady = () => (stop(), resolve());
    const onError = () => (stop(), reject(err));
    connection.addEventListener("ready", onReady);
    connection.addEventListener("reconnect-error", onError);
  });
}

export const listMachines = (hass: HomeAssistant) =>
  read<{ machines: MachineSummary[] }>(hass, { type: "state_machine/list" });

export const getMachine = (hass: HomeAssistant, machineId: string) =>
  read<MachineResult>(hass, { type: "state_machine/get", machine_id: machineId });

export const createMachine = (hass: HomeAssistant, name: string) =>
  hass.callWS<MachineResult>({ type: "state_machine/create", name });

export const updateMachine = (hass: HomeAssistant, machine: Machine) =>
  hass.callWS<MachineResult>({ type: "state_machine/update", machine_id: machine.id, machine });

export const deleteMachine = (hass: HomeAssistant, machineId: string) =>
  hass.callWS<null>({ type: "state_machine/delete", machine_id: machineId });

export const newId = () => Math.random().toString(16).slice(2, 14).padEnd(12, "0");

/** Errors come from HA's backend (`message`) or its connection (`error.message`, e.g. "Connection lost"). */
export function errorMessage(err: unknown): string {
  const e = err as { message?: string; error?: { message?: string } } | undefined;
  return String(e?.message ?? e?.error?.message ?? err);
}

export interface ActivityEntry {
  /** When it happened, or first happened if it repeated. */
  time: string;
  /** For repeats merged into one entry: the latest occurrence, and how many there were. */
  last_time?: string;
  count?: number;
  type: "start" | "transition" | "blocked" | "actions" | "loop" | "error" | "status";
  // start / actions
  state?: string | null;
  state_name?: string | null;
  reason?: "restored" | "initial" | "edited" | "turned_on" | "expired" | null;
  // transition / blocked
  transition_id?: string | null;
  from?: string | null;
  from_name?: string | null;
  to?: string;
  to_name?: string;
  trigger?: string | null;
  trigger_idx?: string | null;
  manual?: boolean;
  on_enter?: boolean;
  user_id?: string | null;
  // loop: the states the check-on-enter transitions went through, ending in the one they'd re-enter
  path_names?: string[];
  // actions
  status?: "finished" | "stopped" | "error" | "off" | "on" | "locked" | "unlocked";
  error?: string | null;
  duration?: number;
  /** The run's trace, while it's kept (see getTrace). */
  run_id?: string;
  // status: turned off or on, locked (until, or until unlocked) or unlocked
  until?: string | null;
  // error
  message?: string;
}

/**
 * `callback` gets the whole log each time it changes, and what's new: the entries just added, or the newest
 * one if it repeated (merged into it). Nothing is new in the log as it was on subscribing, or on clearing.
 * Resolves to unsubscribe.
 */
export function subscribeActivity(
  hass: HomeAssistant,
  machineId: string,
  callback: (entries: ActivityEntry[], added: ActivityEntry[]) => void,
): Promise<() => Promise<void>> {
  let entries: ActivityEntry[] = [];
  return hass.connection.subscribeMessage<{
    entries?: ActivityEntry[];
    added?: ActivityEntry[];
    updated?: ActivityEntry;
  }>(
    (msg) => {
      if (msg.entries) {
        entries = msg.entries;
        callback(entries, []);
        return;
      }
      const added = msg.updated ? [msg.updated] : (msg.added ?? []);
      entries = msg.updated ? [...entries.slice(0, -1), msg.updated] : [...entries, ...added];
      callback(entries, added);
    },
    { type: "state_machine/activity/subscribe", machine_id: machineId },
  );
}

export const clearActivity = (hass: HomeAssistant, machineId: string) =>
  hass.callWS<null>({ type: "state_machine/activity/clear", machine_id: machineId });

// --- duplicate, export, import ---

export const duplicateMachine = (hass: HomeAssistant, machineId: string) =>
  hass.callWS<MachineResult>({ type: "state_machine/duplicate", machine_id: machineId });

export const exportMachine = (hass: HomeAssistant, machineId: string, format: "yaml" | "json") =>
  hass
    .callWS<{ text: string }>({ type: "state_machine/export", machine_id: machineId, format })
    .then((r) => r.text);

/** Creates a machine from exported YAML or JSON. */
export const importMachine = (hass: HomeAssistant, text: string) =>
  hass.callWS<MachineResult>({ type: "state_machine/import", text });

/** Saves `text` as a file through the browser. */
export function download(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadMachine(hass: HomeAssistant, machine: { id: string; name: string }, format: "yaml" | "json") {
  const text = await exportMachine(hass, machine.id, format);
  const base = machine.name.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "").toLowerCase() || "state_machine";
  download(`${base}.${format}`, text, format === "json" ? "application/json" : "application/yaml");
}

// --- off / on, lock / unlock: the entity's services and attributes ---

export interface RunStatus {
  enabled: boolean;
  locked: boolean;
  /** ISO time, or null: locked until unlocked. */
  lockedUntil: string | null;
}

export function runStatus(hass: HomeAssistant, entityId: string | null | undefined): RunStatus | undefined {
  const s = entityId ? hass.states[entityId] : undefined;
  if (!s) return undefined;
  return {
    enabled: s.attributes.enabled !== false,
    locked: !!s.attributes.locked,
    lockedUntil: (s.attributes.locked_until as string | null) ?? null,
  };
}

export const setEnabled = (hass: HomeAssistant, entityId: string, on: boolean) =>
  hass.callService("state_machine", on ? "turn_on" : "turn_off", { entity_id: entityId });

/** `seconds` undefined: until unlocked. */
export const lockMachine = (hass: HomeAssistant, entityId: string, seconds?: number) =>
  hass.callService("state_machine", "lock", {
    entity_id: entityId,
    ...(seconds ? { duration: { seconds } } : {}),
  });

export const unlockMachine = (hass: HomeAssistant, entityId: string) =>
  hass.callService("state_machine", "unlock", { entity_id: entityId });

// --- traces ---

export interface TraceSummary {
  run_id: string;
  state_id: string;
  state_name: string;
  trigger: string | null;
  state: "running" | "stopped";
  script_execution: string | null;
  error?: string;
  timestamp: { start: string; finish: string | null };
}

export interface TraceStep {
  path: string;
  timestamp: string;
  changed_variables?: Record<string, unknown>;
  error?: string;
  result?: Record<string, any>;
  child_id?: unknown;
}

export interface Trace extends TraceSummary {
  trace: Record<string, TraceStep[]>;
  config: { state: string; actions: any[] };
  context: { id: string; user_id: string | null };
}

export const listTraces = (hass: HomeAssistant, machineId: string, stateId?: string) =>
  read<{ traces: TraceSummary[] }>(hass, {
    type: "state_machine/trace/list",
    machine_id: machineId,
    ...(stateId ? { state_id: stateId } : {}),
  }).then((r) => r.traces);

export const getTrace = (hass: HomeAssistant, machineId: string, runId: string) =>
  read<Trace>(hass, { type: "state_machine/trace/get", machine_id: machineId, run_id: runId });
