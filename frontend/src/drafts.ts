import type { Machine } from "./api";

/**
 * Unsaved edits, kept in this browser tab while the editor is gone. HA removes a panel whose tab is hidden
 * for 5 minutes and makes a new one on coming back, and phones drop hidden tabs altogether and reload them.
 */
export interface Draft {
  machine: Machine;
  /** canonical() of the saved machine that was edited, to tell if it has changed since. */
  base: string;
}

const key = (machineId: string) => `state-machine-draft-${machineId}`;

export function storeDraft(machineId: string, draft: Draft): void {
  try {
    sessionStorage.setItem(key(machineId), JSON.stringify(draft));
  } catch (err) {
    console.warn("Couldn't keep the unsaved changes", err); // storage full or blocked
  }
}

export function clearDraft(machineId: string): void {
  try {
    sessionStorage.removeItem(key(machineId));
  } catch {
    // blocked: there's none
  }
}

/** The draft, if there is one, which is then no longer kept. */
export function takeDraft(machineId: string): Draft | undefined {
  try {
    const text = sessionStorage.getItem(key(machineId));
    clearDraft(machineId);
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}
