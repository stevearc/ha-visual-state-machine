import { LitElement, css, html, nothing } from "lit";
import { property, query, state } from "lit/decorators.js";
import { customElement } from "./define";
import {
  type RunStatus,
  errorMessage,
  lockMachine,
  runStatus,
  setEnabled,
  unlockMachine,
} from "./api";
import { durationSeconds, renderDurationInput } from "./duration";
import type { HomeAssistant } from "./ha-types";
import "./popup";
import type { SmPopup } from "./popup";
import { menuStyles, sharedStyles } from "./styles";

/** "in 42 min", "in 3 h 5 min", or for longer, when. */
export function lockedUntilText(until: string, now: number): string {
  const end = new Date(until);
  const left = Math.max(0, Math.round((end.getTime() - now) / 60000));
  if (left < 1) return "less than a minute left";
  if (left < 60) return `${left} min left`;
  if (left < 12 * 60)
    return `${Math.floor(left / 60)} h ${left % 60 ? `${left % 60} min ` : ""}left`;
  const sameDay = end.toDateString() === new Date(now).toDateString();
  const time = end.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  return `until ${sameDay ? "" : end.toLocaleDateString([], { weekday: "short" }) + " "}${time}`;
}

export interface StatusView {
  kind: "running" | "off" | "locked";
  /** "Running", "Off", "Off (locked)", "Locked", "Locked · 42 min left" */
  label: string;
  icon: string;
}

/** How a machine's run status is shown: by the status control, and as a badge in the list. */
export function statusView(status: RunStatus, now: number): StatusView {
  if (!status.enabled) {
    return { kind: "off", label: status.locked ? "Off (locked)" : "Off", icon: "mdi:power" };
  }
  if (status.locked) {
    const left = status.lockedUntil ? ` · ${lockedUntilText(status.lockedUntil, now)}` : "";
    return { kind: "locked", label: `Locked${left}`, icon: "mdi:lock" };
  }
  return { kind: "running", label: "Running", icon: "mdi:play-circle-outline" };
}

/**
 * The machine's run status (running, off, locked) as a toolbar button, which opens controls to turn it
 * off or on and to lock it in its current state, until unlocked or for a while.
 */
@customElement("sm-status-control")
export class SmStatusControl extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property() entityId!: string;
  @property({ type: Boolean }) narrow = false;

  @state() private forever = true;
  @state() private duration: Record<string, number> = { hours: 1 };
  @state() private error?: string;
  @state() private now = Date.now();
  @state() private open = false;

  @query("sm-popup") private popup?: SmPopup;
  private timer?: number;

  connectedCallback(): void {
    super.connectedCallback();
    this.timer = window.setInterval(() => (this.now = Date.now()), 30_000);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.timer);
  }

  private async run(what: () => Promise<unknown>): Promise<void> {
    this.error = undefined;
    try {
      await what();
      this.popup?.close();
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  protected render() {
    const status = runStatus(this.hass, this.entityId);
    if (!status) return nothing;
    const state = this.hass.states[this.entityId]?.state;
    const { kind, label, icon } = statusView(status, this.now);
    return html`
      <sm-popup
        align="end"
        @opened=${() => ((this.error = undefined), (this.open = true))}
        @closed=${() => (this.open = false)}
      >
        <button
          slot="trigger"
          class="status ${kind}"
          title="Running, turned off or locked: click to change"
          aria-label=${label}
        >
          <ha-icon icon=${icon}></ha-icon
          >${this.narrow ? nothing : html`<span>${label}</span>`}
        </button>
        ${this.open ? this.renderPanel(status, state) : nothing}
      </sm-popup>
    `;
  }

  private renderPanel(status: RunStatus, state: string | undefined) {
    return html`
      <div class="panel">
        ${this.error ? html`<div class="error">${this.error}</div>` : nothing}
        ${
          status.enabled
            ? html`<button
                class="menu-item"
                @click=${() => this.run(() => setEnabled(this.hass, this.entityId, false))}
              >
                <ha-icon icon="mdi:power"></ha-icon>
                <div>
                  <div>Turn off</div>
                  <div class="hint">
                    Stops it without deleting it: no transitions, and actions
                    stop
                  </div>
                </div>
              </button>`
            : html`<button
                class="menu-item"
                @click=${() => this.run(() => setEnabled(this.hass, this.entityId, true))}
              >
                <ha-icon icon="mdi:power"></ha-icon>
                <div>
                  <div>Turn on</div>
                  <div class="hint">
                    Carries on from ${state ?? "where it was"}
                  </div>
                </div>
              </button>`
        }
        <div class="menu-sep"></div>
        ${status.locked ? this.renderUnlock(status, state) : this.renderLock(state)}
      </div>
    `;
  }

  private renderUnlock(status: RunStatus, state: string | undefined) {
    const until = status.lockedUntil
      ? `until ${new Date(status.lockedUntil).toLocaleString([], {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        })}`
      : "until it's unlocked";
    return html`
      <div class="section">
        <div class="about">Locked in <b>${state}</b> ${until}.</div>
        <button
          class="btn"
          @click=${() => this.run(() => unlockMachine(this.hass, this.entityId))}
        >
          <ha-icon icon="mdi:lock-open-variant"></ha-icon> Unlock now
        </button>
      </div>
    `;
  }

  private lock(): void {
    const seconds = this.forever ? undefined : durationSeconds(this.duration);
    // Checked here rather than by disabling the button: the duration input only reports a typed time once
    // it loses focus, which clicking a disabled button might not do.
    if (seconds === 0) this.error = "Set a time longer than zero.";
    else this.run(() => lockMachine(this.hass, this.entityId, seconds));
  }

  private renderLock(state: string | undefined) {
    return html`
      <form
        class="section"
        @submit=${(ev: Event) => {
          ev.preventDefault();
          this.lock();
        }}
      >
        <div class="about">
          Lock in <b>${state ?? "its current state"}</b>: its transitions don't
          fire, but its actions keep running. You can still set its state
          yourself.
        </div>
        <label class="choice">
          <input
            type="radio"
            name="lock"
            .checked=${this.forever}
            @change=${() => (this.forever = true)}
          />
          Until I unlock it
        </label>
        <label class="choice">
          <input
            type="radio"
            name="lock"
            .checked=${!this.forever}
            @change=${() => (this.forever = false)}
          />
          For
        </label>
        <div class="duration" @focusin=${() => (this.forever = false)}>
          ${renderDurationInput(this.hass, this.duration, (d) => {
            this.duration = d;
            this.forever = false;
          })}
        </div>
        <button class="btn primary" type="submit">
          <ha-icon icon="mdi:lock"></ha-icon> Lock
        </button>
      </form>
    `;
  }

  static styles = [
    sharedStyles,
    menuStyles,
    css`
      :host {
        display: inline-block;
        background: none;
      }
      .status {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 32px;
        padding: 0 12px;
        border-radius: 16px;
        border: 1px solid rgba(127, 127, 127, 0.4);
        background: rgba(127, 127, 127, 0.12);
        color: inherit;
        font: inherit;
        font-size: 14px;
        cursor: pointer;
        white-space: nowrap;
        --mdc-icon-size: 18px;
      }
      .status:hover {
        background: rgba(127, 127, 127, 0.25);
      }
      .status.off {
        background: var(--disabled-color, #9e9e9e);
        border-color: transparent;
        color: white;
      }
      .status.locked {
        background: var(--warning-color, #ffa600);
        border-color: transparent;
        color: black;
      }
      .panel {
        text-align: left;
        width: 320px;
        max-width: calc(100vw - 16px);
      }
      .menu-item {
        align-items: flex-start;
        white-space: normal;
      }
      .menu-item ha-icon {
        margin-top: 1px;
      }
      .hint {
        font-size: 12px;
        color: var(--secondary-text-color);
      }
      .section {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 8px;
        padding: 8px 14px 10px;
      }
      .about {
        font-size: 13px;
        color: var(--secondary-text-color);
      }
      .about b {
        color: var(--primary-text-color);
        font-weight: 500;
      }
      .choice {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 14px;
      }
      @media (pointer: coarse) {
        .status {
          height: 40px;
          border-radius: 20px;
        }
        .choice {
          min-height: 36px;
        }
        .choice input {
          width: 18px;
          height: 18px;
          margin: 0;
        }
      }
      .duration {
        align-self: stretch;
      }
      .error {
        margin: 6px 14px;
        font-size: 13px;
        color: var(--error-color);
      }
    `,
  ];
}
