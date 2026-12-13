import { LitElement, css, html, nothing } from "lit";
import { property, state } from "lit/decorators.js";
import { customElement } from "./define";
import {
  type MachineSummary,
  createMachine,
  editPath,
  downloadMachine,
  duplicateMachine,
  errorMessage,
  importMachine,
  listMachines,
  runStatus,
} from "./api";
import { areaOf, sortedAreas } from "./areas";
import { type HomeAssistant, navigate } from "./ha-types";
import "./popup";
import { statusView } from "./status-control";
import { menuStyles, sharedStyles } from "./styles";

@customElement("sm-machine-list")
export class SmMachineList extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property({ type: Boolean }) narrow = false;

  @state() private machines?: MachineSummary[];
  @state() private error?: string;
  @state() private newName = "";
  /** The import panel is open, with this text in it. */
  @state() private importing?: string;
  @state() private importError?: string;

  connectedCallback(): void {
    super.connectedCallback();
    this.load();
  }

  private async load(): Promise<void> {
    try {
      this.machines = (await listMachines(this.hass)).machines;
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  private async create(ev: Event): Promise<void> {
    ev.preventDefault();
    const name = this.newName.trim();
    if (!name) return;
    try {
      const res = await createMachine(this.hass, name);
      navigate(editPath(res.machine.id));
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  private async doImport(): Promise<void> {
    this.importError = undefined;
    try {
      const res = await importMachine(this.hass, this.importing ?? "");
      navigate(editPath(res.machine.id));
    } catch (err) {
      this.importError = errorMessage(err);
    }
  }

  private async readFile(ev: Event): Promise<void> {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    this.importing = await file.text();
    this.importError = undefined;
  }

  private async duplicate(m: MachineSummary): Promise<void> {
    try {
      await duplicateMachine(this.hass, m.id);
      await this.load();
    } catch (err) {
      this.error = `Couldn't duplicate ${m.name}: ${errorMessage(err)}`;
    }
  }

  private async export(m: MachineSummary, format: "yaml" | "json"): Promise<void> {
    try {
      await downloadMachine(this.hass, m, format);
    } catch (err) {
      this.error = `Couldn't export ${m.name}: ${errorMessage(err)}`;
    }
  }

  private renderImport() {
    if (this.importing === undefined) return nothing;
    return html`
      <div class="import">
        <div class="import-head">
          <b>Import a state machine</b>
          <span class="muted">Paste its YAML or JSON (as exported), or choose the file.</span>
        </div>
        <textarea
          class="text"
          rows="10"
          spellcheck="false"
          placeholder="name: Hall light&#10;initial_state: ...&#10;states: ..."
          .value=${this.importing}
          @input=${(ev: Event) => (this.importing = (ev.target as HTMLTextAreaElement).value)}
        ></textarea>
        ${this.importError ? html`<ha-alert alert-type="error">${this.importError}</ha-alert>` : nothing}
        <div class="import-actions">
          <label class="btn">
            <ha-icon icon="mdi:file-upload"></ha-icon> Choose file
            <input type="file" accept=".yaml,.yml,.json,application/json,text/yaml" hidden @change=${this.readFile} />
          </label>
          <div class="spacer"></div>
          <button class="btn" @click=${() => ((this.importing = undefined), (this.importError = undefined))}>Cancel</button>
          <button class="btn primary" ?disabled=${!this.importing.trim()} @click=${this.doImport}>
            <ha-icon icon="mdi:import"></ha-icon> Import
          </button>
        </div>
      </div>
    `;
  }

  protected render() {
    return html`
      <div class="toolbar">
        <ha-menu-button .hass=${this.hass} .narrow=${this.narrow}></ha-menu-button>
        <div class="title">State Machines</div>
      </div>
      <div class="content">
        ${this.error ? html`<ha-alert alert-type="error">${this.error}</ha-alert>` : nothing}
        <form class="new" @submit=${this.create}>
          <input
            class="text"
            placeholder="New state machine name"
            .value=${this.newName}
            @input=${(ev: Event) => (this.newName = (ev.target as HTMLInputElement).value)}
          />
          <button class="btn primary" type="submit" ?disabled=${!this.newName.trim()}>
            <ha-icon icon="mdi:plus"></ha-icon> Create
          </button>
          <button
            class="btn"
            type="button"
            title="Create a state machine from exported YAML or JSON"
            @click=${() => (this.importing = this.importing ?? "")}
          >
            <ha-icon icon="mdi:import"></ha-icon> Import
          </button>
        </form>
        ${this.renderImport()}
        ${this.machines === undefined
          ? html`<p class="muted">Loading…</p>`
          : this.machines.length === 0
            ? html`<p class="muted">
                No state machines yet. A state machine is an automation made of states, each with
                actions to run on entering it, and transitions between them, each with triggers and
                conditions.
              </p>`
            : this.renderGroups(this.machines)}
      </div>
    `;
  }

  /** By area (their entities' areas), then those without one; just a list if none has an area. */
  private renderGroups(machines: MachineSummary[]) {
    const list = (ms: MachineSummary[]) =>
      html`<div class="list">${ms.map((m) => this.renderMachine(m))}</div>`;
    const byArea = new Map<string | null, MachineSummary[]>();
    for (const m of machines) {
      const area = areaOf(this.hass, m.entity_id);
      byArea.set(area, [...(byArea.get(area) ?? []), m]);
    }
    if (!byArea.size || (byArea.size === 1 && byArea.has(null))) return list(machines);
    const groups = sortedAreas(this.hass)
      .filter((a) => byArea.has(a.area_id))
      .map((a) => ({ name: a.name, icon: a.icon, machines: byArea.get(a.area_id)! }));
    // An area id the frontend doesn't know (yet): still show its machines.
    for (const [id, ms] of byArea) {
      if (id && !this.hass.areas?.[id]) groups.push({ name: id, icon: undefined, machines: ms });
    }
    if (byArea.has(null)) groups.push({ name: "No area", icon: undefined, machines: byArea.get(null)! });
    return groups.map(
      (g) => html`
        <h2 class="group">
          <ha-icon icon=${g.icon || "mdi:texture-box"}></ha-icon>${g.name}
        </h2>
        ${list(g.machines)}
      `,
    );
  }

  private renderMachine(m: MachineSummary) {
    const entity = m.entity_id ? this.hass.states[m.entity_id] : undefined;
    const current = entity?.state;
    const error = entity?.attributes.error;
    const run = runStatus(this.hass, m.entity_id);
    const status = run && statusView(run, Date.now());
    const off = status?.kind === "off";
    return html`
      <div class="row">
      <a
        class="machine"
        href=${editPath(m.id)}
        @click=${(ev: MouseEvent) => {
          if (ev.ctrlKey || ev.metaKey) return;
          ev.preventDefault();
          navigate(editPath(m.id));
        }}
      >
        <ha-icon icon="mdi:state-machine"></ha-icon>
        <div class="main">
        <div class="info">
          <div class="name">${m.name}</div>
          <div class="muted about">
            ${m.states} state${m.states === 1 ? "" : "s"}, ${m.transitions}
            transition${m.transitions === 1 ? "" : "s"} · ${m.entity_id ?? ""}
          </div>
        </div>
        ${status && status.kind !== "running"
          ? html`<span class="badge ${status.kind}">
              <ha-icon icon=${status.icon}></ha-icon>${status.label}
            </span>`
          : nothing}
        ${error
          ? html`<span class="badge error" title=${error}>Error</span>`
          : current && current !== "unknown" && current !== "unavailable"
            ? html`<span class="badge ${off ? "dim" : ""}">${current}</span>`
            : nothing}
        </div>
        <ha-icon class="chevron" icon="mdi:chevron-right"></ha-icon>
      </a>
      <sm-popup class="row-menu" align="end">
        <button slot="trigger" class="icon-btn" title="More">
          <ha-icon icon="mdi:dots-vertical"></ha-icon>
        </button>
        <div class="menu-title">${m.name}</div>
        <button class="menu-item" role="menuitem" @click=${() => this.duplicate(m)}>
          <ha-icon icon="mdi:content-copy"></ha-icon> Duplicate
        </button>
        <button class="menu-item" role="menuitem" @click=${() => this.export(m, "yaml")}>
          <ha-icon icon="mdi:download"></ha-icon> Export as YAML
        </button>
        <button class="menu-item" role="menuitem" @click=${() => this.export(m, "json")}>
          <ha-icon icon="mdi:code-json"></ha-icon> Export as JSON
        </button>
      </sm-popup>
      </div>
    `;
  }

  static styles = [
    sharedStyles,
    menuStyles,
    css`
      :host {
        display: block;
        height: 100%;
      }
      .content {
        max-width: 800px;
        margin: 0 auto;
        padding: 16px;
      }
      .new {
        display: flex;
        gap: 8px;
        margin-bottom: 16px;
      }
      .new input {
        flex: 1;
      }
      .group {
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 20px 4px 8px;
        font-size: 14px;
        font-weight: 500;
        color: var(--secondary-text-color);
      }
      .group ha-icon {
        --mdc-icon-size: 18px;
      }
      .list {
        display: flex;
        flex-direction: column;
        background: var(--card-background-color);
        border-radius: var(--ha-card-border-radius, 12px);
        border: 1px solid var(--divider-color);
        overflow: hidden;
      }
      .row {
        display: flex;
        align-items: center;
        border-bottom: 1px solid var(--divider-color);
      }
      .row:last-child {
        border-bottom: none;
      }
      .row:hover {
        background: var(--secondary-background-color);
      }
      .machine {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 16px;
        padding: 12px 4px 12px 16px;
        color: inherit;
        text-decoration: none;
      }
      .row-menu {
        margin-right: 8px;
        color: var(--secondary-text-color);
      }
      .import {
        display: flex;
        flex-direction: column;
        gap: 8px;
        margin-bottom: 16px;
        padding: 12px;
        background: var(--card-background-color);
        border-radius: var(--ha-card-border-radius, 12px);
        border: 1px solid var(--divider-color);
      }
      .import-head {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .import textarea {
        font-family: var(--ha-font-family-code, monospace);
        font-size: 13px;
        resize: vertical;
      }
      .import-actions {
        display: flex;
        gap: 8px;
        align-items: center;
      }
      .machine > ha-icon {
        color: var(--state-icon-color, var(--secondary-text-color));
      }
      .main {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 16px;
      }
      .info {
        flex: 1;
        min-width: 0;
      }
      .name {
        font-size: 16px;
      }
      .badge {
        font-size: 13px;
        padding: 2px 10px;
        border-radius: 12px;
        background: var(--primary-color);
        color: var(--text-primary-color, white);
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
        --mdc-icon-size: 14px;
      }
      .badge.error {
        background: var(--error-color);
      }
      .badge.off {
        background: var(--disabled-color, #9e9e9e);
      }
      .badge.locked {
        background: var(--warning-color, #ffa600);
        color: black;
      }
      .badge.dim {
        opacity: 0.6;
      }
      .chevron {
        color: var(--secondary-text-color);
      }
      @media (max-width: 600px) {
        .new {
          flex-wrap: wrap;
        }
        .new input {
          flex-basis: 100%;
        }
        .import-actions {
          flex-wrap: wrap;
        }
        .import-actions label {
          flex-basis: 100%;
          justify-content: center;
          box-sizing: border-box;
        }
        /* The badges go below the name, rather than squeezing it. */
        .main {
          flex-wrap: wrap;
          gap: 6px;
        }
        .info {
          flex-basis: 100%;
        }
        .about {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
      }
    `,
  ];
}
