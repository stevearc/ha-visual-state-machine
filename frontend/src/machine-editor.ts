import { LitElement, css, html, nothing } from "lit";
import { property, query, state } from "lit/decorators.js";
import { customElement } from "./define";
import {
  ANY_STATE,
  ANY_STATE_NAME,
  type ActivityEntry,
  type Machine,
  type StateDef,
  type TransitionDef,
  deleteMachine,
  downloadMachine,
  duplicateMachine,
  editPath,
  errorMessage,
  getMachine,
  newId,
  PANEL_PATH,
  stateName,
  updateMachine,
  subscribeActivity,
} from "./api";
import { describeTransition } from "./describe";
import { clearDraft, storeDraft, takeDraft } from "./drafts";
import { durationSeconds, renderDurationInput } from "./duration";
import "./activity-panel";
import "./graph-view";
import "./info";
import "./popup";
import "./status-control";
import "./trace-view";
import { type SmGraph, type Selection, isTouch } from "./graph-view";
import { type HomeAssistant, navigate } from "./ha-types";
import { areaOf, setArea, sortedAreas } from "./areas";
import { loadHaEditors } from "./load-ha-editors";
import { menuStyles, sharedStyles } from "./styles";

/**
 * JSON for telling whether there are unsaved changes. HA's editors add empty objects (`data: {}`) to
 * configs just by showing them, so those and key order are ignored.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const entries = Object.entries(v).filter(
        ([, x]) => !(x && typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length),
      );
      return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return v;
  });
}

/**
 * Where a click goes, if it's a plain click on a link to another page of this HA (which HA's own click
 * handler would navigate to). Links in other elements' shadow roots count, like the sidebar's.
 */
function navigationTarget(ev: MouseEvent): URL | undefined {
  if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) {
    return undefined;
  }
  const a = ev.composedPath().find((n): n is HTMLAnchorElement => n instanceof HTMLAnchorElement);
  if (!a?.href || a.hasAttribute("download") || (a.target && a.target !== "_self")) return undefined;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin) return undefined;
  if (url.pathname === location.pathname && url.search === location.search) return undefined;
  return url;
}

/** Below this width (px) the toolbar's labels don't fit, with room for the machine's name. */
const COMPACT_WIDTH = 860;

/** What the side panel shows: the first of these that's set, or, with none, it's closed. */
interface View {
  traceRun?: string;
  showActivity: boolean;
  selection: Selection;
}

const CLOSED: View = { showActivity: false, selection: null };
const isOpen = (v: View) => !!(v.traceRun || v.showActivity || v.selection);

/**
 * On a narrow screen the side panel covers the page, so the browser's Back should close it (or return to
 * what it showed before) rather than leave the page. Each view is therefore a history entry at the same
 * URL, with this in its state; depth counts them, with 0 the page itself. HA's dialogs do the same, and
 * keep what's in the state of the entry they open over.
 */
interface ViewEntry {
  machineId: string;
  depth: number;
  view: View;
}

const viewEntry = (state = history.state): ViewEntry | undefined => state?.smView;

@customElement("sm-machine-editor")
export class SmMachineEditor extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property({ type: Boolean, reflect: true }) narrow = false;
  @property() machineId!: string;

  @state() private machine?: Machine;
  /** The machine as last saved (what's running), and its canonical JSON, to tell if there are changes. */
  @state() private saved?: { machine: Machine; json: string };
  @state() private entityId: string | null = null;
  @state() private selection: Selection = null;
  @state() private error?: string;
  @state() private loadError?: string;
  /** The unsaved changes were restored from a draft; conflict: the saved machine had changed since. */
  @state() private restored?: { conflict: boolean; base: string };
  @state() private editorsReady = false;
  @state() private saving = false;
  /** The side panel shows the activity log instead of the selection's details. */
  @state() private showActivity = false;
  /** The side panel shows this run's trace (over the activity log or the selection, which Back returns to). */
  @state() private traceRun?: string;
  /** The running machine's activity log, live; undefined until it arrives. */
  @state() private activity?: ActivityEntry[];
  @state() private activityError?: string;
  /** Bumped on each new activity entry: there may be new runs to list. */
  @state() private activityTick = 0;

  /** The toolbar is short of room (also on a wider screen, next to HA's sidebar): icons and a menu instead. */
  @state() private compact = false;
  private width = new ResizeObserver(() => (this.compact = this.clientWidth < COMPACT_WIDTH));

  @query("sm-graph") private graph?: SmGraph;

  /** canonical(machine), for as long as the machine is that object (edits make new ones: see patch). */
  private canonicalCache?: { machine: Machine; json: string };

  private get dirty(): boolean {
    const machine = this.machine;
    if (!machine) return false;
    if (this.canonicalCache?.machine !== machine) this.canonicalCache = { machine, json: canonical(machine) };
    return this.canonicalCache.json !== this.saved?.json;
  }

  private setSaved(machine: Machine): void {
    this.saved = { machine, json: canonical(machine) };
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.width.observe(this);
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("beforeunload", this.onBeforeUnload);
    // A hidden tab can be dropped without any further event.
    window.addEventListener("pagehide", this.keepDraft);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    // Capturing, to see a click on a link (HA's sidebar, say) before HA's own handler navigates.
    window.addEventListener("click", this.onNavigationClick, true);
    window.addEventListener("popstate", this.onPopState);
    // Only if this element is put back after being detached: the first time, load() starts watching instead.
    // (After its tab was hidden for a while, HA makes a new element, which loads the machine again.)
    if (this.machine) this.watch();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.width.disconnect();
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    window.removeEventListener("pagehide", this.keepDraft);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.keepDraft();
    window.removeEventListener("click", this.onNavigationClick, true);
    window.removeEventListener("popstate", this.onPopState);
    this.unwatch();
  }

  /** A link to another page of HA with unsaved changes here: ask first, as Back does. */
  private onNavigationClick = (ev: MouseEvent) => {
    if (!this.dirty) return;
    const url = navigationTarget(ev);
    if (!url) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!confirm("Discard unsaved changes?")) return;
    this.discard();
    navigate(url.pathname + url.search + url.hash);
  };

  private onVisibilityChange = () => {
    if (document.hidden) this.keepDraft();
  };

  /** Keeps the unsaved changes, if any, for the next editor of this machine to restore. */
  private keepDraft = () => {
    if (!this.machine || !this.saved) return;
    const { machine, saved, restored } = this;
    // After a conflict, the base stays the older one: restoring again should warn again.
    if (this.dirty) storeDraft(machine.id, { machine, base: restored?.conflict ? restored.base : saved.json });
    else clearDraft(machine.id);
  };

  private restoreDraft(): void {
    const saved = this.saved!;
    const draft = takeDraft(saved.machine.id);
    if (!draft || canonical(draft.machine) === saved.json) return;
    this.machine = draft.machine;
    this.restored = { conflict: draft.base !== saved.json, base: draft.base };
  }

  private discard(): void {
    this.machine = this.saved!.machine;
    this.selection = null;
    this.restored = undefined;
  }

  // --- what the side panel shows ---

  private get view(): View {
    return { traceRun: this.traceRun, showActivity: this.showActivity, selection: this.selection };
  }

  private applyView({ traceRun, showActivity, selection }: View): void {
    const m = this.machine;
    // Going back or forward may lead to something deleted since.
    const exists =
      selection?.id === ANY_STATE ||
      (selection?.kind === "state" ? m?.states : m?.transitions)?.some((x) => x.id === selection?.id);
    this.selection = exists ? selection : null;
    this.showActivity = showActivity;
    this.traceRun = traceRun;
  }

  private show(view: View): void {
    if (!isOpen(view)) {
      this.closePanel();
      return;
    }
    const changed = JSON.stringify(view) !== JSON.stringify(this.view);
    this.applyView(view);
    if (changed && this.narrow) this.pushView();
  }

  private pushView(): void {
    const entry = (depth: number, view: View) => ({ smView: { machineId: this.machineId, depth, view } });
    let depth = viewEntry()?.depth;
    if (depth === undefined) {
      depth = 0;
      history.replaceState({ ...history.state, ...entry(0, CLOSED) }, "");
    }
    history.pushState(entry(depth + 1, this.view), "");
  }

  /** Closes the side panel, and drops its history entries: wait for that before navigating elsewhere. */
  private async closePanel(): Promise<void> {
    this.applyView(CLOSED);
    const depth = viewEntry()?.depth;
    if (!depth) return;
    await new Promise((resolve) => {
      window.addEventListener("popstate", resolve, { once: true });
      history.go(-depth);
    });
  }

  /** Back to what the panel showed before, if that's in the history; else to `otherwise`. */
  private previousView(otherwise: View): void {
    if (viewEntry()?.depth) history.back();
    else this.show(otherwise);
  }

  private onPopState = (ev: PopStateEvent) => {
    // Other entries are those of HA's dialogs, over this one.
    const entry = viewEntry(ev.state);
    if (entry?.machineId === this.machineId) this.applyView(entry.view);
  };

  /** Follows the running machine: for the activity panel, and so the graph can flash transitions. */
  private unsubscribe?: Promise<() => Promise<void>>;

  private watch(): void {
    this.unwatch();
    this.unsubscribe = subscribeActivity(this.hass, this.machineId, (entries, added) => {
      this.activity = entries;
      this.activityError = undefined;
      added.forEach((entry) => this.graph?.flash(entry));
      if (added.length) this.activityTick++;
    });
    this.unsubscribe.catch((err) => (this.activityError = errorMessage(err)));
  }

  private unwatch(): void {
    this.unsubscribe?.then((unsub) => unsub()).catch(() => {});
    this.unsubscribe = undefined;
  }

  private onKeyDown = (ev: KeyboardEvent) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "s") {
      ev.preventDefault();
      this.save();
    }
  };

  private onBeforeUnload = (ev: BeforeUnloadEvent) => {
    if (this.dirty) ev.preventDefault();
  };

  protected willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("machineId")) this.load();
    // Turning a phone upright with the panel open: now it covers the page.
    if (changed.has("narrow") && this.narrow && isOpen(this.view) && !viewEntry()?.depth) this.pushView();
  }

  private async load(): Promise<void> {
    this.keepDraft(); // of the machine shown until now
    this.machine = undefined;
    this.restored = undefined;
    this.selection = null;
    this.showActivity = false;
    this.traceRun = undefined;
    this.error = undefined;
    this.loadError = undefined;
    this.activity = undefined;
    this.activityError = undefined;
    loadHaEditors(this.hass).then(
      () => (this.editorsReady = true),
      (err) => (this.error = errorMessage(err)),
    );
    const machineId = this.machineId;
    try {
      const res = await getMachine(this.hass, machineId);
      if (machineId !== this.machineId) return;
      this.machine = res.machine;
      this.setSaved(res.machine);
      this.restoreDraft();
      // After a reload, or after HA removed and remade the page (see drafts.ts).
      const entry = viewEntry();
      if (entry?.machineId === machineId) this.applyView(entry.view);
      this.entityId = res.entity_id;
      if (this.isConnected) this.watch();
    } catch (err) {
      if (machineId === this.machineId) this.loadError = errorMessage(err);
    }
  }

  private async save(): Promise<void> {
    // Saving restarts the machine (unless only the layout changed): not for nothing, e.g. a habitual Ctrl+S.
    if (!this.machine || this.saving || !this.dirty) return;
    this.saving = true;
    const sent = this.machine;
    try {
      const res = await updateMachine(this.hass, sent);
      this.setSaved(res.machine);
      this.restored = undefined;
      clearDraft(sent.id);
      // Edits are new objects (see patch), so this tells whether anything was edited during the save; if
      // so, keep those edits (still unsaved) rather than the saved version.
      if (this.machine === sent) this.machine = res.machine;
      this.entityId = res.entity_id;
      this.error = undefined;
    } catch (err) {
      this.error = errorMessage(err);
    } finally {
      this.saving = false;
    }
  }

  private back(): void {
    if (this.narrow && isOpen(this.view)) {
      this.previousView(CLOSED);
      return;
    }
    if (this.dirty) {
      if (!confirm("Discard unsaved changes?")) return;
      this.discard();
    }
    navigate(PANEL_PATH);
  }

  private async duplicate(): Promise<void> {
    try {
      const res = await duplicateMachine(this.hass, this.machine!.id);
      await this.closePanel();
      navigate(editPath(res.machine.id));
    } catch (err) {
      this.error = `Couldn't duplicate it: ${errorMessage(err)}`;
    }
  }

  private async export(format: "yaml" | "json"): Promise<void> {
    try {
      await downloadMachine(this.hass, this.machine!, format);
    } catch (err) {
      this.error = `Couldn't export it: ${errorMessage(err)}`;
    }
  }

  private async confirmDelete(): Promise<void> {
    if (!this.machine || !confirm(`Delete the state machine "${this.machine.name}"?`)) return;
    try {
      await deleteMachine(this.hass, this.machine.id);
      this.setSaved(this.machine); // nothing left to lose
      await this.closePanel();
      navigate(PANEL_PATH, true);
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  // --- edits ---

  private patch(changes: Partial<Machine>): void {
    this.machine = { ...this.machine!, ...changes };
  }

  private updateState(id: string, changes: Partial<StateDef>): void {
    this.patch({
      states: this.machine!.states.map((s) => (s.id === id ? { ...s, ...changes } : s)),
    });
  }

  private updateTransition(id: string, changes: Partial<TransitionDef>): void {
    this.patch({
      transitions: this.machine!.transitions.map((t) => (t.id === id ? { ...t, ...changes } : t)),
    });
  }

  private addState(pos?: { x: number; y: number }): void {
    const m = this.machine!;
    const names = new Set(m.states.map((s) => s.name));
    let n = m.states.length + 1;
    while (names.has(`State ${n}`)) n++;
    const at = pos ?? this.graph?.center() ?? { x: 0, y: 0 };
    const s: StateDef = {
      id: newId(),
      name: `State ${n}`,
      actions: [],
      rerun_on_start: false,
      x: Math.round(at.x),
      y: Math.round(at.y),
    };
    this.patch({
      states: [...m.states, s],
      initial_state: m.initial_state ?? s.id,
    });
    this.select({ kind: "state", id: s.id });
  }

  private savedState(id: string): StateDef | undefined {
    return this.saved?.machine.states.find((s) => s.id === id);
  }

  /** The saved machine's states, which the running machine (if it is running) can be put in. */
  private settableStates(runError: string | undefined): ReadonlySet<string> {
    if (!this.entityId || !this.saved || runError) return new Set();
    return new Set(this.saved.machine.states.map((s) => s.id));
  }

  /** Debugging: move the running machine to a state now, as selecting it on the entity does. */
  private async setCurrent(id: string): Promise<void> {
    const state = this.savedState(id);
    if (!state || !this.entityId) return;
    try {
      await this.hass.callService("select", "select_option", {
        entity_id: this.entityId,
        option: state.name,
      });
    } catch (err) {
      this.error = `Couldn't set the current state: ${errorMessage(err)}`;
    }
  }

  private deleteState(id: string): void {
    const m = this.machine!;
    const states = m.states.filter((s) => s.id !== id);
    this.patch({
      states,
      transitions: m.transitions.filter((t) => t.from !== id && t.to !== id),
      initial_state: m.initial_state === id ? (states[0]?.id ?? null) : m.initial_state,
    });
    this.closePanel();
  }

  private addTransition(from: string, to: string): void {
    const t: TransitionDef = {
      id: newId(),
      from,
      to,
      alias: "",
      triggers: [],
      after: null,
      conditions: [],
      check_on_enter: false,
    };
    this.patch({ transitions: [...this.machine!.transitions, t] });
    this.select({ kind: "transition", id: t.id });
  }

  private deleteTransition(id: string): void {
    this.patch({ transitions: this.machine!.transitions.filter((t) => t.id !== id) });
    this.closePanel();
  }

  // --- rendering ---

  protected render() {
    if (this.loadError) {
      return html`${this.renderToolbar()}
        <div class="message"><ha-alert alert-type="error">${this.loadError}</ha-alert></div>`;
    }
    if (!this.machine) {
      return html`${this.renderToolbar()}
        <div class="message">Loading…</div>`;
    }
    const entity = this.entityId ? this.hass.states[this.entityId] : undefined;
    const current = (entity?.attributes.state_id as string | undefined) ?? null;
    const runError = entity?.attributes.error as string | undefined;
    return html`
      ${this.renderToolbar()}
      ${this.error
        ? html`<ha-alert alert-type="error" class="banner">${this.error}</ha-alert>`
        : nothing}
      ${this.restored && this.dirty
        ? html`<ha-alert alert-type=${this.restored.conflict ? "warning" : "info"} class="banner restored">
            ${this.restored.conflict
              ? "Restored your unsaved changes, but this state machine was also changed elsewhere. Saving replaces those changes with yours."
              : "Restored your unsaved changes."}
            <button
              slot="action"
              class="btn"
              @click=${() => {
                this.discard();
                this.closePanel();
              }}
            >Discard</button>
          </ha-alert>`
        : nothing}
      ${runError && !this.dirty
        ? html`<ha-alert alert-type="warning" class="banner">Not running: ${runError}</ha-alert>`
        : nothing}
      <div class="body">
        <div class="canvas">
          <sm-graph
            .hass=${this.hass}
            .machine=${this.machine}
            .selection=${this.selection}
            .currentState=${current}
            @select=${(ev: CustomEvent) => this.select(ev.detail.selection)}
            @move-state=${(ev: CustomEvent) => {
              const { id, x, y } = ev.detail;
              if (id === ANY_STATE) this.patch({ any_state: { x, y } });
              else this.updateState(id, { x, y });
            }}
            @connect=${(ev: CustomEvent) => this.addTransition(ev.detail.from, ev.detail.to)}
            @add-state=${(ev: CustomEvent) => this.addState(ev.detail)}
            .settableStates=${this.settableStates(runError)}
            @set-current=${(ev: CustomEvent) => this.setCurrent(ev.detail.id)}
            @delete-state=${(ev: CustomEvent) => this.deleteState(ev.detail.id)}
          ></sm-graph>
          <div class="canvas-tools">
            <button class="btn" @click=${() => this.addState()}>
              <ha-icon icon="mdi:plus"></ha-icon> State
            </button>
            <button class="btn icon" title="Fit to screen" @click=${() => this.graph?.fit()}>
              <ha-icon icon="mdi:fit-to-screen-outline"></ha-icon>
            </button>
          </div>
          <div class="legend">
            ${isTouch()
              ? "Tap a state or a transition to edit it. Press and hold a state to add a transition."
              : html`Click a state's <b>+</b> handle, then the state to go to, to add a transition.
                Double-click to add a state.`}
            <span class="key">
              <svg width="26" height="8" viewBox="0 0 26 8" aria-hidden="true">
                <circle cx="4" cy="4" r="3" />
                <line x1="7" y1="4" x2="26" y2="4" />
              </svg>
              also checked on entering
            </span>
          </div>
        </div>
        ${isOpen(this.view) ? this.renderSidePanel() : nothing}
      </div>
    `;
  }

  private renderToolbar() {
    return html`
      <div class="toolbar ${this.compact ? "compact" : ""}">
        <button class="icon-btn back" title="Back" @click=${this.back}>
          <ha-icon icon="mdi:arrow-left"></ha-icon>
        </button>
        ${this.machine
          ? html`<input
              class="title-input"
              .value=${this.machine.name}
              aria-label="State machine name"
              @input=${(ev: Event) => this.patch({ name: (ev.target as HTMLInputElement).value })}
            />`
          : html`<div class="title">State machine</div>`}
        ${this.entityId && !this.compact
          ? html`<span class="entity-id" title="The entity holding the current state"
              >${this.entityId}</span
            >`
          : nothing}
        ${this.compact ? nothing : this.renderArea()}
        <div class="spacer"></div>
        ${this.entityId
          ? html`<sm-status-control .hass=${this.hass} .entityId=${this.entityId} .narrow=${this.compact}></sm-status-control>`
          : nothing}
        ${this.machine
          ? html`
              ${this.compact
                ? nothing
                : html`<button
                    class="btn toolbar-btn ${this.showActivity ? "active" : ""}"
                    title="Show what this state machine has been doing"
                    @click=${this.toggleActivity}
                  >
                    <ha-icon icon="mdi:history"></ha-icon> Activity
                  </button>`}
              ${this.renderMoreMenu()} ${this.renderSave()}
            `
          : nothing}
      </div>
    `;
  }

  private renderSave() {
    const label = this.saving ? "Saving…" : this.dirty ? "Save" : "Saved";
    return html`<button
      class="btn primary save ${this.compact ? "icon" : ""}"
      title=${this.compact ? label : nothing}
      aria-label=${label}
      ?disabled=${!this.dirty || this.saving}
      @click=${this.save}
    >
      ${this.compact
        ? html`<ha-icon icon=${this.dirty ? "mdi:content-save" : "mdi:check"}></ha-icon>`
        : label}
    </button>`;
  }

  /**
   * Duplicate, export (of the saved machine: save first) and delete. In the compact toolbar, also what doesn't
   * fit in the toolbar.
   */
  private renderMoreMenu() {
    const unsaved = this.dirty ? "Save first: this uses the saved state machine" : "";
    return html`
      <sm-popup align="end">
        <button slot="trigger" class="icon-btn" title="More">
          <ha-icon icon="mdi:dots-vertical"></ha-icon>
        </button>
        ${this.compact
          ? html`
              ${this.entityId ? html`<div class="menu-title">${this.entityId}</div>` : nothing}
              <button class="menu-item" role="menuitem" @click=${() => this.show({ ...CLOSED, showActivity: true })}>
                <ha-icon icon="mdi:history"></ha-icon> Activity
              </button>
              <div class="menu-area">${this.renderArea()}</div>
              <div class="menu-sep"></div>
            `
          : nothing}
        <button class="menu-item" role="menuitem" ?disabled=${this.dirty} title=${unsaved} @click=${this.duplicate}>
          <ha-icon icon="mdi:content-copy"></ha-icon> Duplicate
        </button>
        <button class="menu-item" role="menuitem" ?disabled=${this.dirty} title=${unsaved || "Download it, to back it up or share it"}
          @click=${() => this.export("yaml")}>
          <ha-icon icon="mdi:download"></ha-icon> Export as YAML
        </button>
        <button class="menu-item" role="menuitem" ?disabled=${this.dirty} title=${unsaved || "Download it, to back it up or share it"}
          @click=${() => this.export("json")}>
          <ha-icon icon="mdi:code-json"></ha-icon> Export as JSON
        </button>
        <div class="menu-sep"></div>
        <button class="menu-item danger" role="menuitem" @click=${this.confirmDelete}>
          <ha-icon icon="mdi:delete"></ha-icon> Delete
        </button>
      </sm-popup>
    `;
  }

  /** The machine's area: its entity's, saved at once as in HA's entity settings (not with Save). */
  private renderArea() {
    if (!this.entityId) return nothing;
    const entityId = this.entityId;
    const current = areaOf(this.hass, entityId);
    return html`
      <label class="area" title="The area this state machine belongs to (its entity's area)">
        <ha-icon icon="mdi:texture-box"></ha-icon>
        <select
          aria-label="Area"
          @change=${async (ev: Event) => {
            const value = (ev.target as HTMLSelectElement).value || null;
            try {
              await setArea(this.hass, entityId, value);
            } catch (err) {
              this.error = `Couldn't set the area: ${errorMessage(err)}`;
            }
          }}
        >
          <option value="" ?selected=${!current}>No area</option>
          ${sortedAreas(this.hass).map(
            (a) => html`<option value=${a.area_id} ?selected=${a.area_id === current}>${a.name}</option>`,
          )}
        </select>
      </label>
    `;
  }

  /** Select something on the graph and show its details. */
  private select(selection: Selection): void {
    this.show({ selection, showActivity: !selection && this.showActivity });
  }

  private toggleActivity(): void {
    this.show({ ...CLOSED, showActivity: !this.showActivity || !!this.traceRun });
  }

  private renderSidePanel() {
    const sel = this.selection!;
    const content = this.traceRun
      ? html`<sm-trace
          .hass=${this.hass}
          .machine=${this.machine!}
          .runId=${this.traceRun}
          @back=${() => this.previousView({ ...this.view, traceRun: undefined })}
          @select-run=${(ev: CustomEvent) => (this.traceRun = ev.detail.runId)}
        ></sm-trace>`
      : this.showActivity
      ? html`<sm-activity
          .hass=${this.hass}
          .machine=${this.machine!}
          .entries=${this.activity}
          .error=${this.activityError}
          @select=${(ev: CustomEvent) => {
            // Selects it on the graph next to the log, or if the log covers that, shows its details.
            if (this.narrow) this.select(ev.detail.selection);
            else this.show({ ...this.view, selection: ev.detail.selection });
          }}
        ></sm-activity>`
      : sel.kind === "transition"
        ? this.renderTransitionPanel(this.machine!.transitions.find((t) => t.id === sel.id))
        : sel.id === ANY_STATE
          ? this.renderAnyStatePanel()
          : this.renderStatePanel(this.machine!.states.find((s) => s.id === sel.id));
    return html`<div
      class="side"
      @show-trace=${(ev: CustomEvent) => this.show({ ...this.view, traceRun: ev.detail.runId })}
    >
      <div class="close-row">
        <button class="icon-btn close" title="Close" @click=${this.closePanel}>
          <ha-icon icon="mdi:close"></ha-icon>
        </button>
      </div>
      ${content}
    </div>`;
  }

  private renderEditor(kind: "trigger" | "condition" | "action", value: unknown[], onChange: (v: any[]) => void) {
    if (!this.editorsReady) return html`<div class="muted">Loading editor…</div>`;
    const changed = (ev: CustomEvent) => {
      ev.stopPropagation();
      onChange(ev.detail.value);
    };
    switch (kind) {
      case "trigger":
        return html`<ha-automation-trigger
          .hass=${this.hass}
          .narrow=${this.narrow}
          .triggers=${value}
          @value-changed=${changed}
        ></ha-automation-trigger>`;
      case "condition":
        return html`<ha-automation-condition
          .hass=${this.hass}
          .narrow=${this.narrow}
          .conditions=${value}
          @value-changed=${changed}
        ></ha-automation-condition>`;
      case "action":
        return html`<ha-automation-action
          .hass=${this.hass}
          .narrow=${this.narrow}
          .actions=${value}
          @value-changed=${changed}
        ></ha-automation-action>`;
    }
  }

  private renderStatePanel(s: StateDef | undefined) {
    if (!s) return nothing;
    const m = this.machine!;
    const isInitial = m.initial_state === s.id;
    const outgoing = m.transitions.filter((t) => t.from === s.id);
    const incoming = m.transitions.filter((t) => t.to === s.id && t.from !== s.id);
    const nameTaken = m.states.some((o) => o.id !== s.id && o.name === s.name);
    return html`
      <div class="kind">State</div>
      <label class="field">
        <span>Name</span>
        <input
          .value=${s.name}
          @input=${(ev: Event) =>
            this.updateState(s.id, { name: (ev.target as HTMLInputElement).value })}
        />
        ${nameTaken ? html`<span class="field-error">Another state has this name</span>` : nothing}
      </label>
      <div class="check-row initial">
        <label class="check">
          <input
            type="checkbox"
            .checked=${isInitial}
            ?disabled=${isInitial}
            @change=${() => this.patch({ initial_state: s.id })}
          />
          Initial state
        </label>
        <sm-info label="Initial state">Where the machine starts when it has no saved state.</sm-info>
      </div>

      <h3>Then do</h3>
      <p class="muted">Runs on entering this state. Leaving the state stops anything still running.</p>
      ${this.renderEditor("action", s.actions, (actions) => this.updateState(s.id, { actions }))}
      <div class="check-row rerun">
        <label class="check">
          <input
            type="checkbox"
            .checked=${!!s.rerun_on_start}
            @change=${(ev: Event) =>
              this.updateState(s.id, { rerun_on_start: (ev.target as HTMLInputElement).checked })}
          />
          Also run them when the machine starts up in this state
        </label>
        <sm-info label="Running the actions on start-up">
          After a restart or an edit, the machine comes back in the state it was in. Its actions don't run
          again unless this is on. Turn it on for actions that set things up or keep running (waits,
          loops), and leave it off for one-off ones like notifications.
        </sm-info>
      </div>
      ${this.entityId && this.savedState(s.id)
        ? html`<h3>Recent runs</h3>
            <sm-trace-runs
              .hass=${this.hass}
              .machineId=${m.id}
              .stateId=${s.id}
              .tick=${this.activityTick}
            ></sm-trace-runs>`
        : nothing}

      <h3>Transitions</h3>
      ${outgoing.length || incoming.length
        ? html`<div class="links">
            ${outgoing.map((t) => this.renderTransitionLink(t, "out"))}
            ${incoming.map((t) => this.renderTransitionLink(t, "in"))}
          </div>`
        : html`<p class="muted">None yet.</p>`}
      ${this.renderAddTransition(s.id)}

      <div class="danger-zone">
        <button class="btn danger" @click=${() => this.deleteState(s.id)}>
          <ha-icon icon="mdi:delete"></ha-icon> Delete state
        </button>
      </div>
    `;
  }

  private renderAnyStatePanel() {
    const m = this.machine!;
    const transitions = m.transitions.filter((t) => t.from === ANY_STATE);
    return html`
      <div class="kind">${ANY_STATE_NAME}</div>
      <p>
        Transitions from here are watched in every state, except the state they go to. Use them for
        things that should win no matter where the machine is, like "away mode turned on".
      </p>
      <h3>Transitions</h3>
      ${transitions.length
        ? html`<div class="links">${transitions.map((t) => this.renderTransitionLink(t, "out"))}</div>`
        : html`<p class="muted">None yet.</p>`}
      ${this.renderAddTransition(ANY_STATE)}
    `;
  }

  private renderAddTransition(from: string) {
    return html`
      <label class="field">
        <span>Add a transition to</span>
        <select
          @change=${(ev: Event) => {
            const select = ev.target as HTMLSelectElement;
            if (select.value) this.addTransition(from, select.value);
            select.value = "";
          }}
        >
          <option value="">Choose a state…</option>
          ${this.machine!.states.map(
            (o) => html`<option value=${o.id}>${o.name}${o.id === from ? " (itself)" : ""}</option>`,
          )}
        </select>
      </label>
    `;
  }

  private renderTransitionLink(t: TransitionDef, dir: "in" | "out") {
    const other = stateName(this.machine!, dir === "out" ? t.to : t.from);
    return html`<button
      class="link"
      @click=${() => this.select({ kind: "transition", id: t.id })}
    >
      <ha-icon icon=${dir === "out" ? "mdi:arrow-right" : "mdi:arrow-left"}></ha-icon>
      <b>${other}</b>
      <span class="muted">${describeTransition(this.hass, t)}</span>
    </button>`;
  }

  /** The built-in timeout, fired like a trigger. */
  private renderAfter(t: TransitionDef) {
    const after = t.after;
    const where = t.from === ANY_STATE ? "any one state" : `"${stateName(this.machine!, t.from)}"`;
    return html`
      <div class="check-row after">
        <label class="check">
          <input
            type="checkbox"
            .checked=${after != null}
            @change=${(ev: Event) =>
              this.updateTransition(t.id, {
                after: (ev.target as HTMLInputElement).checked ? { minutes: 5 } : null,
              })}
          />
          After a set time in ${where}
        </label>
        <sm-info label="After a set time">
          Counted from entering the state, also while the machine is locked, turned off or restarting. If
          the conditions below don't hold when the time is up, the machine stays, and the time starts over
          when the state is next entered.
        </sm-info>
      </div>
      ${after != null
        ? html`
            ${renderDurationInput(this.hass, after, (d) => this.updateTransition(t.id, { after: d }))}
            ${durationSeconds(after) > 0
              ? nothing
              : html`<p class="field-error">Set a time longer than zero.</p>`}
          `
        : nothing}
    `;
  }

  private renderCheckOnEnter(t: TransitionDef) {
    const from =
      t.from === ANY_STATE
        ? `any state (except ${stateName(this.machine!, t.to) ?? "the target"})`
        : `"${stateName(this.machine!, t.from)}"`;
    // Without conditions it would always be taken. One that's on anyway (from an import, say) can still
    // be turned off.
    const disabled = !t.conditions.length && !t.check_on_enter;
    const checkbox = html`
      <label class="check ${disabled ? "disabled" : ""}" slot=${disabled ? "anchor" : nothing}>
        <input
          type="checkbox"
          .checked=${!!t.check_on_enter}
          ?disabled=${disabled}
          @change=${(ev: Event) =>
            this.updateTransition(t.id, {
              check_on_enter: (ev.target as HTMLInputElement).checked,
            })}
        />
        Also check on entering ${from}
      </label>
    `;
    return html`
      <div class="check-row on-enter">
        ${disabled
          ? html`<sm-info wrap class="why-disabled">
              ${checkbox}Disabled because this transition has no conditions. Add one under "And if" to turn
              this on.
            </sm-info>`
          : checkbox}
        <sm-info label="Checking on entering">
          Evaluate this transition as soon as the machine enters ${from} without
          waiting for a trigger. If taken, the state will not run its actions.
        </sm-info>
      </div>
      ${t.check_on_enter && !t.conditions.length
        ? html`<ha-alert alert-type="warning">
            With no conditions this is always taken, so the machine never stays in ${from}.
          </ha-alert>`
        : nothing}
    `;
  }

  private renderTransitionPanel(t: TransitionDef | undefined) {
    if (!t) return nothing;
    const states = this.machine!.states;
    const stateSelect = (value: string, onChange: (id: string) => void, any = false) => html`
      <select @change=${(ev: Event) => onChange((ev.target as HTMLSelectElement).value)}>
        ${any
          ? html`<option value=${ANY_STATE} ?selected=${value === ANY_STATE}>${ANY_STATE_NAME}</option>`
          : nothing}
        ${states.map((s) => html`<option value=${s.id} ?selected=${s.id === value}>${s.name}</option>`)}
      </select>
    `;
    return html`
      <div class="kind">Transition</div>
      <div class="row">
        <label class="field">
          <span>From</span>
          ${stateSelect(t.from, (from) => this.updateTransition(t.id, { from }), true)}
        </label>
        <ha-icon class="arrow" icon="mdi:arrow-right"></ha-icon>
        <label class="field">
          <span>To</span>
          ${stateSelect(t.to, (to) => this.updateTransition(t.id, { to }))}
        </label>
      </div>
      <label class="field">
        <span>Label (optional)</span>
        <input
          .value=${t.alias}
          placeholder=${describeTransition(this.hass, { ...t, alias: "" })}
          @input=${(ev: Event) =>
            this.updateTransition(t.id, { alias: (ev.target as HTMLInputElement).value })}
        />
      </label>

      <h3>When</h3>
      <p class="muted">
        ${t.from === ANY_STATE
          ? `Watched in every state except ${stateName(this.machine!, t.to) ?? "the target"}.`
          : 'Watched only while the machine is in the "from" state.'}
      </p>
      ${this.renderEditor("trigger", t.triggers, (triggers) => this.updateTransition(t.id, { triggers }))}

      ${this.renderAfter(t)}
      ${this.renderCheckOnEnter(t)}

      <h3>And if</h3>
      ${this.renderEditor("condition", t.conditions, (conditions) =>
        this.updateTransition(t.id, {
          conditions,
          // It needs a condition: removing the last one turns it off.
          ...(t.conditions.length && !conditions.length ? { check_on_enter: false } : {}),
        }),
      )}

      <div class="danger-zone">
        <button class="btn danger" @click=${() => this.deleteTransition(t.id)}>
          <ha-icon icon="mdi:delete"></ha-icon> Delete transition
        </button>
      </div>
    `;
  }

  static styles = [
    sharedStyles,
    menuStyles,
    css`
      :host {
        display: flex;
        flex-direction: column;
        /* The panel container doesn't pass a height down; the panel fills the viewport. */
        height: 100vh;
        /* Less the padding HA gives the panel around a phone's notch and home bar. */
        height: calc(100dvh - var(--safe-area-inset-top, 0px) - var(--safe-area-inset-bottom, 0px));
      }
      .title-input {
        font: inherit;
        font-size: 20px;
        color: inherit;
        background: transparent;
        border: 1px solid transparent;
        border-radius: 4px;
        padding: 4px 8px;
        min-width: 0;
        width: 30ch;
        text-overflow: ellipsis;
      }
      .compact .title-input {
        flex: 1;
        font-size: 18px;
        padding: 4px;
      }
      .compact .spacer {
        display: none;
      }
      .toolbar > :not(.title-input, .entity-id) {
        flex-shrink: 0;
      }
      .title-input:hover,
      .title-input:focus {
        border-color: rgba(255, 255, 255, 0.5);
        outline: none;
      }
      .area {
        display: flex;
        align-items: center;
        gap: 4px;
        margin-left: 12px;
        color: var(--app-header-text-color, inherit);
      }
      .area ha-icon {
        --mdc-icon-size: 18px;
        opacity: 0.7;
      }
      .area select {
        font: inherit;
        font-size: 14px;
        color: inherit;
        background: transparent;
        border: 1px solid transparent;
        border-radius: 6px;
        padding: 4px 2px;
        cursor: pointer;
        max-width: 160px;
      }
      .area select:hover,
      .area select:focus {
        border-color: var(--divider-color);
      }
      .menu-area .area {
        margin: 0;
        padding: 0 14px;
        min-height: 44px;
        gap: 10px;
        color: inherit;
      }
      .menu-area select {
        flex: 1;
        min-width: 0;
        max-width: none;
        font-size: 16px;
      }
      .area option {
        color: var(--primary-text-color);
        background: var(--card-background-color);
      }
      .entity-id {
        font-size: 13px;
        opacity: 0.8;
        margin-left: 8px;
        font-family: var(--code-font-family, monospace);
        min-width: 0;
        flex-shrink: 100; /* before the name does */
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .banner {
        display: block;
        margin: 8px 16px 0;
      }
      .message {
        padding: 16px;
      }
      .body {
        flex: 1;
        display: flex;
        min-height: 0;
        position: relative;
      }
      .canvas {
        flex: 1;
        position: relative;
        min-width: 0;
      }
      sm-graph {
        position: absolute;
        inset: 0;
      }
      .canvas-tools {
        position: absolute;
        top: 12px;
        left: 12px;
        display: flex;
        gap: 8px;
      }
      .legend .key {
        white-space: nowrap;
        margin-left: 12px;
      }
      .legend .key svg {
        vertical-align: middle;
        margin-right: 2px;
      }
      .legend .key circle {
        fill: none;
        stroke: var(--purple-color, #926bc7);
        stroke-width: 1.5;
      }
      .legend .key line {
        stroke: var(--purple-color, #926bc7);
        stroke-width: 1.5;
      }
      .legend {
        position: absolute;
        bottom: 8px;
        left: 12px;
        right: 12px;
        font-size: 12px;
        color: var(--secondary-text-color);
        pointer-events: none;
      }
      .side {
        width: clamp(380px, 40%, 640px);
        overflow-y: auto;
        border-left: 1px solid var(--divider-color);
        background: var(--card-background-color);
        padding: 16px;
        box-sizing: border-box;
        position: relative;
      }
      :host([narrow]) .side {
        position: absolute;
        inset: 0;
        width: auto;
        border: none;
        z-index: 2;
      }
      .check-row {
        display: flex;
        align-items: flex-start;
        gap: 4px;
        margin-top: 12px;
        font-size: 14px; /* as .check, for the info icon's line height */
      }
      .check.disabled {
        color: var(--disabled-text-color, var(--secondary-text-color));
        cursor: not-allowed;
      }
      .check.disabled input {
        pointer-events: none;
      }
      .check-row.after + ha-selector {
        display: block;
        margin-top: 8px;
      }
      .check-row.on-enter + ha-alert {
        display: block;
        margin-top: 8px;
      }
      .toolbar-btn {
        background: none;
        color: inherit;
        border-color: transparent;
        margin-right: 4px;
      }
      .toolbar-btn.active {
        background: rgba(127, 127, 127, 0.18);
      }
      /* Takes no space, and stays in reach while the panel scrolls. */
      .close-row {
        position: sticky;
        top: 0;
        z-index: 3;
        height: 0;
        display: flex;
        justify-content: flex-end;
      }
      .close {
        flex: none;
        margin: -8px -8px 0 0;
        background: var(--card-background-color);
        color: var(--secondary-text-color);
      }
      .close:hover {
        background: var(--secondary-background-color);
      }
      .kind {
        margin-bottom: 12px;
      }
      h3 {
        margin: 24px 0 4px;
        font-size: 16px;
        font-weight: 500;
      }
      h3 + .muted {
        margin-top: 0;
      }
      .row {
        display: flex;
        align-items: flex-end;
        gap: 8px;
      }
      .row .field {
        flex: 1;
      }
      .arrow {
        margin-bottom: 18px;
        color: var(--secondary-text-color);
      }
      .links {
        display: flex;
        flex-direction: column;
        gap: 4px;
        margin-bottom: 12px;
      }
      .link {
        display: flex;
        align-items: center;
        gap: 8px;
        text-align: left;
        background: none;
        border: 1px solid var(--divider-color);
        border-radius: 8px;
        padding: 6px 10px;
        color: var(--primary-text-color);
        cursor: pointer;
        font: inherit;
      }
      @media (pointer: coarse) {
        .check-row {
          margin-top: 4px;
        }
        .check-row > sm-info:not([wrap]) {
          margin-top: 8px; /* as .check's padding */
        }
        .link {
          min-height: 44px;
        }
      }
      .link:hover {
        background: var(--secondary-background-color);
      }
      .link .muted {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .danger-zone {
        margin-top: 32px;
        padding-top: 16px;
        border-top: 1px solid var(--divider-color);
      }
    `,
  ];
}
