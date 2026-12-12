import { LitElement, css, html, nothing } from "lit";
import { property, state } from "lit/decorators.js";
import { customElement } from "./define";
import { ANY_STATE, type ActivityEntry, type Machine, clearActivity, errorMessage } from "./api";
import { describeTrigger } from "./describe";
import type { HomeAssistant } from "./ha-types";
import { sharedStyles } from "./styles";

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

function timeAgo(iso: string, now: number): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return Math.abs(seconds) < 10 ? "just now" : relative.format(seconds, "second");
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return s ? `${m} min ${s} s` : `${m} min`;
}

interface Row {
  icon: string;
  tone?: "warning" | "error" | "muted";
  title: string;
  detail?: string;
  transitionId?: string;
  /** Opens this run's trace. */
  runId?: string;
}

/**
 * The machine's activity log (kept live by the editor, see subscribeActivity), newest first. Fires
 * `select` with a transition selection when an entry for a transition that still exists is clicked.
 */
@customElement("sm-activity")
export class SmActivity extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property({ attribute: false }) machine!: Machine;
  /** Undefined while loading. */
  @property({ attribute: false }) entries?: ActivityEntry[];
  /** Why the log can't be shown. */
  @property({ attribute: false }) error?: string;

  @state() private clearError?: string;
  @state() private now = Date.now();

  private timer?: number;

  connectedCallback(): void {
    super.connectedCallback();
    this.timer = window.setInterval(() => (this.now = Date.now()), 15000);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.timer);
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("entries")) this.now = Date.now();
  }

  private async clear(): Promise<void> {
    if (!confirm("Clear this state machine's activity?")) return;
    try {
      await clearActivity(this.hass, this.machine.id); // the emptied log comes through the subscription
      this.clearError = undefined;
    } catch (err) {
      this.clearError = errorMessage(err);
    }
  }

  private triggerText(e: ActivityEntry): string | undefined {
    const t = this.machine.transitions.find((t) => t.id === e.transition_id);
    const trigger = t && e.trigger_idx != null ? t.triggers[Number(e.trigger_idx)] : undefined;
    const text = trigger ? describeTrigger(this.hass, trigger) : (e.trigger ?? undefined);
    return t?.from === ANY_STATE && text ? `${text} (from any state)` : text;
  }

  private row(e: ActivityEntry): Row {
    const exists = this.machine.transitions.some((t) => t.id === e.transition_id);
    switch (e.type) {
      case "transition":
        return {
          icon: e.manual ? "mdi:gesture-tap" : "mdi:arrow-right-bold",
          title: `${e.from_name ?? "?"} → ${e.to_name}`,
          detail: e.manual
            ? "Set manually"
            : e.on_enter
              ? `Checked on entering ${e.from_name}, which was passed through`
              : this.triggerText(e),
          transitionId: exists ? (e.transition_id ?? undefined) : undefined,
        };
      case "blocked":
        return {
          icon: "mdi:cancel",
          tone: "warning",
          title: `${e.from_name ?? "?"} → ${e.to_name}`,
          detail: `${this.triggerText(e) ?? "Triggered"}, but the conditions weren't met`,
          transitionId: exists ? (e.transition_id ?? undefined) : undefined,
        };
      case "actions": {
        const row: Row =
          e.status === "error"
            ? { icon: "mdi:alert-circle", tone: "error", title: `${e.state_name}: actions failed`, detail: e.error ?? undefined }
            : e.status === "stopped"
              ? { icon: "mdi:stop-circle-outline", tone: "muted", title: `${e.state_name}: actions stopped`, detail: "Left the state before they finished" }
              : {
                  icon: "mdi:check-circle-outline",
                  tone: "muted",
                  title: `${e.state_name}: actions finished`,
                  detail: e.duration != null ? `After ${formatDuration(e.duration)}` : undefined,
                };
        return { ...row, runId: e.run_id };
      }
      case "status":
        switch (e.status) {
          case "off":
            return { icon: "mdi:power", tone: "warning", title: "Turned off", detail: "Its transitions and actions stopped" };
          case "on":
            return { icon: "mdi:power", title: "Turned on" };
          case "locked":
            return {
              icon: "mdi:lock",
              tone: "warning",
              title: `Locked in ${e.state_name ?? "its state"}`,
              detail: e.until ? `Until ${new Date(e.until).toLocaleString()}` : "Until unlocked",
            };
          default:
            return {
              icon: "mdi:lock-open-variant",
              title: "Unlocked",
              detail: e.reason === "expired" ? "The lock's time was up" : undefined,
            };
        }
      case "start":
        return {
          icon: "mdi:play-circle-outline",
          tone: "muted",
          title: `Started in ${e.state_name ?? "no state"}`,
          detail:
            e.reason === "restored"
              ? "Restored after a restart"
              : e.reason === "edited"
                ? "Restarted after an edit"
                : e.reason === "turned_on"
                  ? "Turned on"
                  : "The initial state",
        };
      case "loop":
        return {
          icon: "mdi:sync-alert",
          tone: "error",
          title: "Check-on-enter transitions looped",
          detail: `${(e.path_names ?? []).join(" → ")}: stopped in ${e.state_name}`,
        };
      case "error":
        return { icon: "mdi:alert", tone: "error", title: "Can't run", detail: e.message };
    }
  }

  protected render() {
    return html`
      <div class="header">
        <div class="kind">Activity</div>
        <div class="spacer"></div>
        ${this.entries?.length
          ? html`<button class="btn small" @click=${this.clear}>Clear</button>`
          : nothing}
      </div>
      ${this.error || this.clearError
        ? html`<ha-alert alert-type="error">${this.error ?? this.clearError}</ha-alert>`
        : nothing}
      ${this.entries === undefined
        ? this.error
          ? nothing
          : html`<p class="muted">Loading…</p>`
        : this.entries.length === 0
          ? html`<p class="muted">Nothing yet. Transitions, blocked transitions and action runs show up here.</p>`
          : html`<ol>
              ${[...this.entries].reverse().map((e) => this.renderEntry(e))}
            </ol>`}
    `;
  }

  private renderEntry(e: ActivityEntry) {
    const r = this.row(e);
    const body = html`
      <ha-icon class="icon ${r.tone ?? ""}" icon=${r.icon}></ha-icon>
      <div class="text">
        <div class="title">
          ${r.title}
          ${e.count && e.count > 1 ? html`<span class="count">×${e.count}</span>` : nothing}
        </div>
        ${r.detail ? html`<div class="detail">${r.detail}</div>` : nothing}
        ${e.count && e.count > 1
          ? html`<div class="detail">
              ${e.count} times in a row, first
              <time datetime=${e.time} title=${new Date(e.time).toLocaleString()}
                >${timeAgo(e.time, this.now)}</time
              >
            </div>`
          : nothing}
      </div>
      <time
        class="when"
        datetime=${e.last_time ?? e.time}
        title=${new Date(e.last_time ?? e.time).toLocaleString()}
      >
        ${timeAgo(e.last_time ?? e.time, this.now)}
      </time>
    `;
    return html`<li class=${r.tone ?? ""}>
      ${r.runId
        ? html`<button
            class="entry"
            title="Show this run step by step"
            @click=${() =>
              this.dispatchEvent(
                new CustomEvent("show-trace", { detail: { runId: r.runId }, bubbles: true, composed: true }),
              )}
          >
            ${body}
          </button>`
        : r.transitionId
        ? html`<button
            class="entry"
            title="Show this transition"
            @click=${() =>
              this.dispatchEvent(
                new CustomEvent("select", {
                  detail: { selection: { kind: "transition", id: r.transitionId } },
                }),
              )}
          >
            ${body}
          </button>`
        : html`<div class="entry">${body}</div>`}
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
        margin-bottom: 8px;
        padding-right: 40px; /* the panel's close button */
      }
      .btn.small {
        height: 28px;
        padding: 0 10px;
        font-size: 13px;
      }
      ol {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      .entry {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        width: 100%;
        padding: 8px 4px;
        border: none;
        border-bottom: 1px solid var(--divider-color);
        background: none;
        color: inherit;
        font: inherit;
        text-align: left;
        box-sizing: border-box;
      }
      button.entry {
        cursor: pointer;
      }
      button.entry:hover {
        background: var(--secondary-background-color);
      }
      .icon {
        --mdc-icon-size: 20px;
        color: var(--primary-color);
        margin-top: 1px;
      }
      .icon.muted {
        color: var(--secondary-text-color);
      }
      .icon.warning {
        color: var(--warning-color, #ff9800);
      }
      .icon.error {
        color: var(--error-color);
      }
      .text {
        flex: 1;
        min-width: 0;
      }
      .title {
        font-size: 14px;
      }
      li.muted .title {
        color: var(--secondary-text-color);
      }
      .detail {
        font-size: 12px;
        color: var(--secondary-text-color);
        overflow-wrap: anywhere;
      }
      time.when {
        font-size: 12px;
        color: var(--secondary-text-color);
        white-space: nowrap;
      }
      .count {
        display: inline-block;
        font-size: 11px;
        font-weight: 500;
        padding: 0 6px;
        margin-left: 4px;
        border-radius: 8px;
        background: var(--secondary-background-color);
        color: var(--secondary-text-color);
        vertical-align: 1px;
      }
    `,
  ];
}

declare global {
  interface HTMLElementTagNameMap {
    "sm-activity": SmActivity;
  }
}
