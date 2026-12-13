import { LitElement, css, html, nothing } from "lit";
import { property, state } from "lit/decorators.js";
import { customElement } from "./define";
import { type Machine, type Trace, type TraceStep, type TraceSummary, errorMessage, getTrace, listTraces } from "./api";
import { describeAction, describeCondition } from "./describe";
import type { HomeAssistant } from "./ha-types";
import { sharedStyles } from "./styles";

function seconds(from: string, to: string): string {
  const s = (new Date(to).getTime() - new Date(from).getTime()) / 1000;
  return s < 10 ? `${s.toFixed(2)} s` : s < 120 ? `${s.toFixed(1)} s` : `${Math.round(s / 60)} min`;
}

function clock(time: string): string {
  return new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

/** How a run ended, for its summary and the run picker. */
export function runOutcome(t: TraceSummary): { icon: string; tone: string; text: string } {
  if (t.state === "running") return { icon: "mdi:progress-clock", tone: "running", text: "Running" };
  if (t.error) return { icon: "mdi:alert-circle", tone: "error", text: "Failed" };
  if (t.script_execution === "cancelled") return { icon: "mdi:stop-circle-outline", tone: "muted", text: "Stopped" };
  return { icon: "mdi:check-circle-outline", tone: "ok", text: "Finished" };
}

/**
 * The config at a trace path such as action/2/choose/0/sequence/1, if it can be found: an action, a
 * condition, or a list of conditions (an if's or a choose option's, as a whole).
 */
function configAt(actions: unknown[], path: string): { node?: any; kind: "action" | "condition" } {
  const segs = path.split("/").slice(1); // after "action"
  let node: any = actions;
  for (const seg of segs) {
    if (node == null) break;
    const index = /^\d+$/.test(seg);
    // A name in the path that the config doesn't have, as "condition" in if/condition/0: it names the
    // list's items.
    if (!index && Array.isArray(node)) continue;
    node = index ? node[Number(seg)] : node[seg];
  }
  if (Array.isArray(node)) return { node: { condition: "and", conditions: node }, kind: "condition" };
  const nonNumeric = segs.filter((s) => !/^\d+$/.test(s));
  const last = nonNumeric[nonNumeric.length - 1];
  const kind = last === "conditions" || last === "if" || last === "condition" || last === "while" || last === "until"
    ? "condition"
    : "action";
  return { node: node && typeof node === "object" && !Array.isArray(node) ? node : undefined, kind };
}

/**
 * One run of a state's actions, step by step, as HA's automation traces show them: which steps ran,
 * what they returned, and which one failed and why. Fires `back`.
 */
@customElement("sm-trace")
export class SmTrace extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property({ attribute: false }) machine!: Machine;
  @property() runId!: string;

  @state() private trace?: Trace;
  @state() private runs?: TraceSummary[];
  @state() private error?: string;

  private refresh?: number;

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.refresh);
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("runId")) {
      this.trace = undefined;
      this.load();
    }
  }

  private async load(): Promise<void> {
    clearTimeout(this.refresh);
    const runId = this.runId;
    try {
      const [trace, runs] = await Promise.all([
        getTrace(this.hass, this.machine.id, runId),
        listTraces(this.hass, this.machine.id),
      ]);
      if (runId !== this.runId) return;
      this.trace = trace;
      this.runs = runs;
      this.error = undefined;
      // Still running (a wait, say): follow it.
      if (trace.state === "running" && this.isConnected) this.refresh = window.setTimeout(() => this.load(), 1000);
    } catch (err) {
      if (runId === this.runId) this.error = errorMessage(err);
    }
  }

  protected render() {
    return html`
      <div class="header">
        <button class="icon-btn" title="Back" @click=${() => this.dispatchEvent(new CustomEvent("back"))}>
          <ha-icon icon="mdi:arrow-left"></ha-icon>
        </button>
        <div class="kind">Trace</div>
      </div>
      ${this.renderPicker()}
      ${this.error
        ? html`<ha-alert alert-type="warning">${this.error}</ha-alert>`
        : !this.trace
          ? html`<p class="muted">Loading…</p>`
          : this.renderTrace(this.trace)}
    `;
  }

  private renderPicker() {
    const runs = this.runs ?? [];
    if (runs.length < 2 && !runs.some((r) => r.run_id !== this.runId)) return nothing;
    return html`
      <label class="field">
        <span>Run</span>
        <select
          @change=${(ev: Event) =>
            this.dispatchEvent(
              new CustomEvent("select-run", { detail: { runId: (ev.target as HTMLSelectElement).value } }),
            )}
        >
          ${runs.map(
            (r) => html`<option value=${r.run_id} ?selected=${r.run_id === this.runId}>
              ${clock(r.timestamp.start)} · ${r.state_name} · ${runOutcome(r).text}
            </option>`,
          )}
        </select>
      </label>
    `;
  }

  private renderTrace(t: Trace) {
    const outcome = runOutcome(t);
    const start = t.timestamp.start;
    const steps = Object.entries(t.trace);
    const ran = new Set(steps.map(([path]) => path));
    const actions = t.config.actions ?? [];
    const trigger = t.trace.trigger?.[0]?.changed_variables?.trigger as Record<string, any> | undefined;
    return html`
      <div class="summary ${outcome.tone}">
        <ha-icon icon=${outcome.icon}></ha-icon>
        <div>
          <div class="title">
            ${t.config.state}: ${outcome.text.toLowerCase()}
            ${t.timestamp.finish ? html`<span class="muted">after ${seconds(start, t.timestamp.finish)}</span>` : nothing}
          </div>
          <div class="muted">
            ${new Date(start).toLocaleString()} ·
            ${trigger?.description ? `entered on ${trigger.description}` : "set manually"}
          </div>
          ${t.error ? html`<div class="error-text">${t.error}</div>` : nothing}
          ${outcome.tone === "muted" ? html`<div class="muted">The machine left the state before they finished.</div>` : nothing}
        </div>
      </div>
      <ol class="steps">
        ${steps
          // Not the trigger, nor a state condition's check of each of its entities (it has its own row).
          .filter(([path]) => path !== "trigger" && !/\/entity_id\/\d+$/.test(path))
          .flatMap(([path, elements]) => elements.map((e, i) => this.renderStep(t, path, e, i, elements.length)))}
        ${actions.map((a, i) =>
          ran.has(`action/${i}`)
            ? nothing
            : html`<li class="step skipped">
                <ha-icon icon="mdi:circle-outline"></ha-icon>
                <div class="text">
                  <div>${describeAction(this.hass, a)}</div>
                  <div class="muted">Not run</div>
                </div>
              </li>`,
        )}
      </ol>
      ${actions.length === 0 ? html`<p class="muted">This state has no actions.</p>` : nothing}
    `;
  }

  private renderStep(t: Trace, path: string, e: TraceStep, i: number, of: number) {
    const { node, kind } = configAt(t.config.actions ?? [], path);
    const depth = Math.max(0, path.split("/").filter((s) => /^\d+$/.test(s)).length - 1);
    const label = node
      ? kind === "condition"
        ? describeCondition(this.hass, node)
        : node.sequence && node.conditions
          ? `Option: ${describeCondition(this.hass, { condition: "and", conditions: node.conditions })}`
          : describeAction(this.hass, node)
      : (path.split("/").filter((s) => !/^\d+$/.test(s)).pop() ?? path).replace(/_/g, " ");
    const failedCheck = e.result && e.result.result === false;
    const tone = e.error ? "error" : failedCheck ? "false" : "ok";
    const icon = e.error ? "mdi:alert-circle" : failedCheck ? "mdi:close-circle-outline" : "mdi:check-circle-outline";
    const details = { ...(e.result ?? {}), ...(e.changed_variables ? { variables: e.changed_variables } : {}) };
    return html`<li class="step ${tone}" style="--depth:${depth}">
      <ha-icon icon=${icon}></ha-icon>
      <div class="text">
        <div>
          ${kind === "condition" ? html`<span class="muted">Condition:</span> ` : nothing}${label}
          ${of > 1 ? html`<span class="muted">(${i + 1} of ${of})</span>` : nothing}
        </div>
        ${e.error ? html`<div class="error-text">${e.error}</div>` : nothing}
        ${failedCheck ? html`<div class="muted">Didn't hold</div>` : nothing}
        ${Object.keys(details).length
          ? html`<details>
              <summary>Details</summary>
              <pre>${JSON.stringify(details, null, 2)}</pre>
            </details>`
          : nothing}
      </div>
      <span class="when" title=${new Date(e.timestamp).toLocaleString()}>+${seconds(t.timestamp.start, e.timestamp)}</span>
    </li>`;
  }

  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        background: none;
      }
      .header {
        display: flex;
        align-items: center;
        gap: 4px;
        margin: -8px 0 8px -8px;
        padding-right: 40px; /* the panel's close button */
      }
      .summary {
        display: flex;
        gap: 10px;
        padding: 10px 12px;
        margin-bottom: 12px;
        border-radius: var(--sm-radius);
        background: var(--secondary-background-color);
      }
      .summary.error {
        background: rgba(var(--rgb-error-color, 219, 68, 55), 0.12);
      }
      .summary > ha-icon {
        flex: none;
      }
      .summary.error > ha-icon,
      .step.error > ha-icon {
        color: var(--error-color);
      }
      .summary.ok > ha-icon,
      .step.ok > ha-icon {
        color: var(--success-color, #43a047);
      }
      .summary.running > ha-icon {
        color: var(--primary-color);
      }
      .title {
        font-weight: 500;
      }
      .error-text {
        color: var(--error-color);
        font-size: 13px;
        margin-top: 2px;
        overflow-wrap: anywhere;
      }
      .steps {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      .step {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 6px 0 6px calc(var(--depth, 0) * 20px);
        border-bottom: 1px solid var(--divider-color);
        font-size: 14px;
        --mdc-icon-size: 18px;
      }
      .step > ha-icon {
        flex: none;
        margin-top: 1px;
        color: var(--secondary-text-color);
      }
      .step.error {
        background: rgba(var(--rgb-error-color, 219, 68, 55), 0.08);
      }
      .step.skipped {
        color: var(--secondary-text-color);
      }
      .text {
        flex: 1;
        min-width: 0;
      }
      .when {
        flex: none;
        font-size: 12px;
        color: var(--secondary-text-color);
        font-variant-numeric: tabular-nums;
      }
      details {
        margin-top: 2px;
        font-size: 12px;
      }
      summary {
        cursor: pointer;
        color: var(--secondary-text-color);
      }
      pre {
        margin: 4px 0 0;
        padding: 6px 8px;
        max-height: 240px;
        overflow: auto;
        border-radius: 6px;
        background: var(--secondary-background-color);
        font-size: 12px;
      }
    `,
  ];
}

/** A state's latest runs, newest first, each opening its trace (fires `show-trace`). */
@customElement("sm-trace-runs")
export class SmTraceRuns extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property() machineId!: string;
  @property() stateId!: string;
  /** Changes when there may be new runs. */
  @property({ type: Number }) tick = 0;

  @state() private runs?: TraceSummary[];

  protected willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("stateId") || changed.has("machineId") || changed.has("tick")) this.load();
  }

  private async load(): Promise<void> {
    const stateId = this.stateId;
    try {
      const runs = await listTraces(this.hass, this.machineId, stateId);
      if (stateId === this.stateId) this.runs = runs.slice(0, 5);
    } catch {
      this.runs = [];
    }
  }

  protected render() {
    if (!this.runs) return nothing;
    if (!this.runs.length) return html`<p class="muted">No runs since Home Assistant started.</p>`;
    return html`<div class="runs">
      ${this.runs.map((r) => {
        const o = runOutcome(r);
        return html`<button
          class="run ${o.tone}"
          title="Show this run step by step"
          @click=${() => this.dispatchEvent(new CustomEvent("show-trace", { detail: { runId: r.run_id }, bubbles: true, composed: true }))}
        >
          <ha-icon icon=${o.icon}></ha-icon>
          <span class="what">${o.text}${r.error ? html`: <span class="err">${r.error}</span>` : nothing}</span>
          <span class="muted">${clock(r.timestamp.start)}</span>
        </button>`;
      })}
    </div>`;
  }

  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        background: none;
      }
      .runs {
        display: flex;
        flex-direction: column;
        border: 1px solid var(--divider-color);
        border-radius: var(--sm-radius);
        overflow: hidden;
      }
      .run {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 10px;
        border: none;
        border-bottom: 1px solid var(--divider-color);
        background: none;
        color: var(--primary-text-color);
        font: inherit;
        font-size: 14px;
        text-align: left;
        cursor: pointer;
        --mdc-icon-size: 18px;
      }
      @media (pointer: coarse) {
        .run {
          min-height: 44px;
        }
      }
      .run:last-child {
        border-bottom: none;
      }
      .run:hover {
        background: var(--secondary-background-color);
      }
      .run.error ha-icon,
      .err {
        color: var(--error-color);
      }
      .run.ok ha-icon {
        color: var(--success-color, #43a047);
      }
      .what {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    `,
  ];
}
