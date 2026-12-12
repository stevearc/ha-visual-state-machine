import { LitElement, css, html } from "lit";
import { property } from "lit/decorators.js";
import { customElement } from "./define";
import type { HomeAssistant, Route } from "./ha-types";
import "./machine-editor";
import "./machine-list";

/** The sidebar panel: PANEL_PATH lists machines, editPath(id) edits one. */
@customElement("state-machine-panel")
export class StateMachinePanel extends LitElement {
  @property({ attribute: false }) hass!: HomeAssistant;
  @property({ type: Boolean }) narrow = false;
  @property({ attribute: false }) route?: Route;

  protected render() {
    const match = this.route?.path.match(/^\/edit\/([^/]+)/);
    if (match) {
      return html`<sm-machine-editor
        .hass=${this.hass}
        .narrow=${this.narrow}
        .machineId=${match[1]}
      ></sm-machine-editor>`;
    }
    return html`<sm-machine-list .hass=${this.hass} .narrow=${this.narrow}></sm-machine-list>`;
  }

  static styles = css`
    :host {
      display: block;
      height: 100%;
    }
  `;
}
